package ingest

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/p2p-media/node/internal/config"
	"github.com/p2p-media/node/internal/media"
	"github.com/p2p-media/node/internal/p2p"
)

var seqRegex = regexp.MustCompile(`(\d+)\.(ts|m4s)$`)

type JobInfo struct {
	ChannelID  string           `json:"channelId"`
	SourceType media.SourceType `json:"sourceType"`
	AssetID    string           `json:"assetId,omitempty"`
	InputURL   string           `json:"inputUrl,omitempty"`
	StartedAt  int64            `json:"startedAt"`
	LastError  string           `json:"lastError,omitempty"`
	Running    bool             `json:"running"`
}

type activeJob struct {
	info        JobInfo
	vodCacheKey string
	cancel      context.CancelFunc
	done        chan struct{}
}

type Manager struct {
	cfg   *config.Config
	store *media.Store
	mesh  *p2p.Mesh

	ffmpegPath      string
	ffmpegAvailable bool

	mu   sync.Mutex
	jobs map[string]*activeJob
}

func NewManager(cfg *config.Config, store *media.Store, mesh *p2p.Mesh) *Manager {
	path, err := exec.LookPath(cfg.FFmpegBin)
	return &Manager{
		cfg:             cfg,
		store:           store,
		mesh:            mesh,
		ffmpegPath:      path,
		ffmpegAvailable: err == nil,
		jobs:            make(map[string]*activeJob),
	}
}

func (m *Manager) FFmpegAvailable() bool {
	return m.ffmpegAvailable
}

func (m *Manager) ListJobs() []JobInfo {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]JobInfo, 0, len(m.jobs))
	for _, j := range m.jobs {
		out = append(out, j.info)
	}
	return out
}

// ActiveVODCacheKeys returns the set of vod-cache directory names currently in use by running jobs.
func (m *Manager) ActiveVODCacheKeys() map[string]bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make(map[string]bool, len(m.jobs))
	for _, j := range m.jobs {
		if j.vodCacheKey != "" {
			out[j.vodCacheKey] = true
		}
	}
	return out
}

type VODLiveOptions struct {
	AssetID   string `json:"assetId"`
	Loop      bool   `json:"loop"`
	Transcode bool   `json:"transcode"` // true = re-encode H.264/AAC for max browser compatibility
}

type vodSliceEntry struct {
	filename      string
	seq           int64
	duration      float64
	mediaStartSec float64
	size          int
}

// StartVODLive slices the uploaded video asset ONCE into reusable HLS segments
// (vod_000000.ts .. vod_000N.ts) and drives a lightweight Go virtual live clock.
// Because FFmpeg runs without -re/-stream_loop and exits once slicing completes:
//   - Origin CPU drops to 0% after initial slicing.
//   - Disk usage stays constant at 1x movie size regardless of loop count.
//   - On loop #2..#∞, segment filenames are reused so edge nodes hit local cache
//     with ZERO repeat cross-node P2P bandwidth!
func (m *Manager) StartVODLive(channelID string, opts VODLiveOptions) (*JobInfo, error) {
	ch, ok := m.store.GetChannel(channelID)
	if !ok {
		return nil, fmt.Errorf("channel %q not found", channelID)
	}
	asset, ok := m.store.GetAsset(opts.AssetID)
	if !ok {
		return nil, fmt.Errorf("asset %q not found on this node", opts.AssetID)
	}
	if _, err := os.Stat(asset.Path); err != nil {
		return nil, fmt.Errorf("asset file missing: %w", err)
	}

	variant := "copy"
	if opts.Transcode {
		variant = "x264"
	}
	vodCacheKey := m.store.VODCacheKey(asset.ID, variant)
	cacheDir := m.store.VODCacheDir(asset.ID, variant)
	vodPlaylistPath := filepath.Join(cacheDir, "vod.m3u8")

	alreadySliced := isVODCacheComplete(vodPlaylistPath)
	if !alreadySliced && !m.ffmpegAvailable {
		return nil, errors.New("ffmpeg is not installed on this backend node (install ffmpeg or use HTTP push ingest / Docker image)")
	}

	m.Stop(channelID)

	if !alreadySliced {
		_ = os.RemoveAll(cacheDir)
		if err := os.MkdirAll(cacheDir, 0o755); err != nil {
			return nil, err
		}
	}

	ch.SourceType = media.SourceVODLive
	ch.Live = true
	ch.OriginNodeID = m.cfg.NodeID
	ch.CurrentAssetID = asset.ID
	ch.StartedAt = time.Now().UnixMilli()
	ch.LatestSeq = 0
	ch = m.store.PutChannel(ch)
	m.mesh.AnnounceChannel(ch)

	info := m.spawnVODVirtualLiveJob(ch, asset, vodCacheKey, cacheDir, vodPlaylistPath, alreadySliced, opts)
	go m.store.CleanupDisk(m.ActiveVODCacheKeys())
	return &info, nil
}

func (m *Manager) spawnVODVirtualLiveJob(
	ch *media.Channel,
	asset *media.Asset,
	vodCacheKey, cacheDir, vodPlaylistPath string,
	alreadySliced bool,
	opts VODLiveOptions,
) JobInfo {
	ctx, cancel := context.WithCancel(context.Background())
	job := &activeJob{
		info: JobInfo{
			ChannelID:  ch.ID,
			SourceType: media.SourceVODLive,
			AssetID:    asset.ID,
			InputURL:   asset.OriginalName,
			StartedAt:  time.Now().UnixMilli(),
			Running:    true,
		},
		vodCacheKey: vodCacheKey,
		cancel:      cancel,
		done:        make(chan struct{}),
	}

	m.mu.Lock()
	m.jobs[ch.ID] = job
	m.mu.Unlock()

	slicerDone := make(chan struct{})

	go func() {
		defer close(job.done)
		defer func() {
			cancel()
			<-slicerDone
			if !alreadySliced && !isVODCacheComplete(vodPlaylistPath) {
				_ = os.RemoveAll(cacheDir)
			}
		}()

		var (
			entriesMu    sync.RWMutex
			entries      []vodSliceEntry
			slicingDone  bool
			slicingErr   error
			registered   = make(map[string]bool)
			accumSec     float64
		)

		syncCacheDir := func() {
			rawPl, err := os.ReadFile(vodPlaylistPath)
			if err != nil {
				return
			}
			plStr := string(rawPl)
			parsed := parseOrderedPlaylist(plStr)
			if len(parsed) == 0 {
				return
			}

			entriesMu.Lock()
			defer entriesMu.Unlock()
			for _, item := range parsed {
				if registered[item.filename] {
					continue
				}
				srcPath := filepath.Join(cacheDir, item.filename)
				st, err := os.Stat(srcPath)
				if err != nil || st.Size() == 0 {
					continue
				}
				seq := int64(len(entries))
				entry := vodSliceEntry{
					filename:      item.filename,
					seq:           seq,
					duration:      item.duration,
					mediaStartSec: accumSec,
					size:          int(st.Size()),
				}
				if err := m.store.RegisterDiskSegment(ch.ID, entry.filename, srcPath, entry.seq, entry.duration, entry.mediaStartSec, entry.size); err != nil {
					log.Printf("[vod:%s] failed registering %s: %v", ch.ID, entry.filename, err)
					continue
				}
				accumSec += entry.duration
				entries = append(entries, entry)
				registered[item.filename] = true
			}
		}

		// Phase 1: Ensure the movie is sliced once (background goroutine so playback starts within ~1s!)
		if alreadySliced {
			close(slicerDone)
			syncCacheDir()
			entriesMu.Lock()
			slicingDone = true
			entriesMu.Unlock()
			log.Printf("[vod:%s] reusing pre-sliced VOD cache (%d segments) from %s", ch.ID, len(entries), cacheDir)
		} else {
			segmentPattern := filepath.Join(cacheDir, "vod_%06d.ts")
			args := []string{"-hide_banner", "-loglevel", "warning", "-i", asset.Path}
			if opts.Transcode {
				args = append(args,
					"-c:v", "libx264", "-preset", "veryfast",
					"-g", "48", "-keyint_min", "48", "-sc_threshold", "0",
					"-c:a", "aac", "-b:a", "128k", "-ar", "48000",
				)
			} else {
				args = append(args, "-c:v", "copy", "-c:a", "aac", "-b:a", "128k")
			}
			args = append(args,
				"-f", "hls",
				"-hls_time", "2",
				"-hls_list_size", "0",
				"-hls_playlist_type", "event",
				"-hls_flags", "independent_segments+temp_file",
				"-hls_segment_filename", segmentPattern,
				vodPlaylistPath,
			)

			go func() {
				defer close(slicerDone)
				log.Printf("[vod:%s] starting single-pass VOD slicer: %s %s", ch.ID, m.ffmpegPath, strings.Join(args, " "))
				cmd := exec.CommandContext(ctx, m.ffmpegPath, args...)
				cmd.Stdout = os.Stdout
				cmd.Stderr = os.Stderr
				err := cmd.Run()
				syncCacheDir()
				entriesMu.Lock()
				slicingDone = true
				slicingErr = err
				count := len(entries)
				entriesMu.Unlock()
				if err != nil && !errors.Is(err, context.Canceled) {
					log.Printf("[vod:%s] single-pass slicer failed: %v", ch.ID, err)
				} else if err == nil {
					log.Printf("[vod:%s] single-pass slicing finished (%d segments); FFmpeg exited (0%% CPU)", ch.ID, count)
				}
			}()
		}

		// Phase 2: Virtual Live Loop Clock — advances live index.m3u8 in real time
		type windowItem struct {
			entry         vodSliceEntry
			discontinuity bool
		}
		var liveWindow []windowItem
		var liveSeq int64
		var runErr error

		for {
			if ctx.Err() != nil {
				break
			}

			entriesMu.RLock()
			done := slicingDone
			sErr := slicingErr
			total := len(entries)
			entriesMu.RUnlock()

			if !done {
				syncCacheDir()
				entriesMu.RLock()
				total = len(entries)
				done = slicingDone
				sErr = slicingErr
				entriesMu.RUnlock()
			}

			if total == 0 {
				if done {
					runErr = sErr
					break
				}
				select {
				case <-ctx.Done():
					break
				case <-time.After(150 * time.Millisecond):
					continue
				}
			}

			var idx int
			if done {
				if !opts.Loop && int(liveSeq) >= total {
					// Single-play VOD reached the end cleanly
					break
				}
				idx = int(liveSeq % int64(total))
			} else {
				if int(liveSeq) >= total {
					// Slicer still catching up to playback cursor; wait briefly
					select {
					case <-ctx.Done():
						break
					case <-time.After(150 * time.Millisecond):
						continue
					}
				}
				idx = int(liveSeq)
			}

			entriesMu.RLock()
			cur := entries[idx]
			entriesMu.RUnlock()

			discontinuity := idx == 0 && liveSeq > 0
			liveWindow = append(liveWindow, windowItem{
				entry:         cur,
				discontinuity: discontinuity,
			})
			if len(liveWindow) > 15 {
				liveWindow = liveWindow[len(liveWindow)-15:]
			}

			firstMediaSeq := liveSeq - int64(len(liveWindow)) + 1
			if firstMediaSeq < 0 {
				firstMediaSeq = 0
			}

			targetDur := 2
			for _, w := range liveWindow {
				if d := int(w.entry.duration + 0.99); d > targetDur {
					targetDur = d
				}
			}

			var pl strings.Builder
			pl.WriteString("#EXTM3U\n")
			pl.WriteString("#EXT-X-VERSION:3\n")
			pl.WriteString(fmt.Sprintf("#EXT-X-TARGETDURATION:%d\n", targetDur))
			pl.WriteString(fmt.Sprintf("#EXT-X-MEDIA-SEQUENCE:%d\n", firstMediaSeq))
			for i, w := range liveWindow {
				if i > 0 && w.discontinuity {
					pl.WriteString("#EXT-X-DISCONTINUITY\n")
				}
				pl.WriteString(fmt.Sprintf("#EXTINF:%.3f,\n%s\n", w.entry.duration, w.entry.filename))
			}
			livePlaylist := pl.String()
			m.store.PutPlaylist(ch.ID, livePlaylist)

			latestCh, _ := m.store.GetChannel(ch.ID)
			if latestCh != nil {
				latestCh.LatestSeq = liveSeq
				latestCh.UpdatedAt = time.Now().UnixMilli()
				latestCh = m.store.PutChannel(latestCh)
			}

			// Announce with the REUSABLE canonical filename + seq so edge nodes reuse
			// their cached copy on loop #2..#∞ with ZERO repeat segment transfers!
			announceSeg := &media.Segment{
				ChannelID:     ch.ID,
				Filename:      cur.filename,
				Seq:           cur.seq,
				Duration:      cur.duration,
				MediaStartSec: cur.mediaStartSec,
				Data:          make([]byte, 0), // size metadata carried via Size in AnnounceSegmentMeta
				OriginNodeID:  m.cfg.NodeID,
			}
			m.mesh.AnnounceSegmentMeta(latestCh, announceSeg, cur.size, livePlaylist)

			liveSeq++

			// Pace next tick by this segment's real playback duration (bootstrap first 3 quickly
			// so players have a ready 6s initial live window immediately on start!)
			if liveSeq <= 3 {
				continue
			}
			waitDur := time.Duration(cur.duration * float64(time.Second))
			if waitDur < 500*time.Millisecond {
				waitDur = 500 * time.Millisecond
			}
			select {
			case <-ctx.Done():
				break
			case <-time.After(waitDur):
			}
		}

		m.mu.Lock()
		if current, ok := m.jobs[ch.ID]; ok && current == job {
			current.info.Running = false
			if runErr != nil && !errors.Is(runErr, context.Canceled) {
				current.info.LastError = runErr.Error()
			}
			delete(m.jobs, ch.ID)
		}
		m.mu.Unlock()

		if latest, exists := m.store.GetChannel(ch.ID); exists && latest.OriginNodeID == m.cfg.NodeID && latest.StartedAt == ch.StartedAt {
			latest.Live = false
			latest.SourceType = media.SourceIdle
			latest.CurrentAssetID = ""
			latest = m.store.PutChannel(latest)
			m.store.ClearChannelStream(ch.ID)
			m.mesh.AnnounceChannel(latest)
		}
	}()

	return job.info
}

type LiveListenOptions struct {
	Port      int  `json:"port,omitempty"`
	Transcode bool `json:"transcode"`
}

func (m *Manager) StartRTMPListen(channelID string, opts LiveListenOptions) (*JobInfo, error) {
	if !m.ffmpegAvailable {
		return nil, errors.New("ffmpeg is not installed on this backend node")
	}
	ch, ok := m.store.GetChannel(channelID)
	if !ok {
		return nil, fmt.Errorf("channel %q not found", channelID)
	}

	port := opts.Port
	if port <= 0 {
		port = m.cfg.RTMPPort
	}
	rtmpURL := fmt.Sprintf("rtmp://0.0.0.0:%d/live/%s", port, ch.StreamKey)

	m.Stop(channelID)

	workDir := m.store.LiveDir(channelID)
	_ = os.RemoveAll(workDir)
	if err := os.MkdirAll(workDir, 0o755); err != nil {
		return nil, err
	}

	playlistPath := filepath.Join(workDir, "index.m3u8")
	segmentPattern := filepath.Join(workDir, "seg_%06d.ts")

	args := []string{"-hide_banner", "-loglevel", "warning", "-listen", "1", "-i", rtmpURL}
	if opts.Transcode {
		args = append(args,
			"-c:v", "libx264", "-preset", "veryfast", "-tune", "zerolatency",
			"-g", "48", "-keyint_min", "48", "-sc_threshold", "0",
			"-c:a", "aac", "-b:a", "128k",
		)
	} else {
		args = append(args, "-c", "copy")
	}
	args = append(args,
		"-f", "hls",
		"-hls_time", "2",
		"-hls_list_size", "15",
		"-hls_flags", "delete_segments+independent_segments+temp_file+omit_endlist",
		"-hls_segment_filename", segmentPattern,
		playlistPath,
	)

	ch.SourceType = media.SourceRTMP
	ch.Live = true
	ch.OriginNodeID = m.cfg.NodeID
	ch.CurrentAssetID = ""
	ch.StartedAt = time.Now().UnixMilli()
	ch = m.store.PutChannel(ch)
	m.mesh.AnnounceChannel(ch)

	info := m.spawnFFmpegJob(ch, media.SourceRTMP, "", rtmpURL, workDir, args)
	return &info, nil
}

func (m *Manager) StartSRTListen(channelID string, opts LiveListenOptions) (*JobInfo, error) {
	if !m.ffmpegAvailable {
		return nil, errors.New("ffmpeg is not installed on this backend node")
	}
	ch, ok := m.store.GetChannel(channelID)
	if !ok {
		return nil, fmt.Errorf("channel %q not found", channelID)
	}

	port := opts.Port
	if port <= 0 {
		port = m.cfg.SRTPort
	}
	srtURL := fmt.Sprintf("srt://0.0.0.0:%d?mode=listener&transtype=live&latency=200000&streamid=%s", port, ch.StreamKey)

	m.Stop(channelID)

	workDir := m.store.LiveDir(channelID)
	_ = os.RemoveAll(workDir)
	if err := os.MkdirAll(workDir, 0o755); err != nil {
		return nil, err
	}

	playlistPath := filepath.Join(workDir, "index.m3u8")
	segmentPattern := filepath.Join(workDir, "seg_%06d.ts")

	args := []string{"-hide_banner", "-loglevel", "warning", "-i", srtURL}
	if opts.Transcode {
		args = append(args,
			"-c:v", "libx264", "-preset", "veryfast", "-tune", "zerolatency",
			"-g", "48", "-keyint_min", "48", "-sc_threshold", "0",
			"-c:a", "aac", "-b:a", "128k",
		)
	} else {
		args = append(args, "-c", "copy")
	}
	args = append(args,
		"-f", "hls",
		"-hls_time", "2",
		"-hls_list_size", "15",
		"-hls_flags", "delete_segments+independent_segments+temp_file+omit_endlist",
		"-hls_segment_filename", segmentPattern,
		playlistPath,
	)

	ch.SourceType = media.SourceSRT
	ch.Live = true
	ch.OriginNodeID = m.cfg.NodeID
	ch.CurrentAssetID = ""
	ch.StartedAt = time.Now().UnixMilli()
	ch = m.store.PutChannel(ch)
	m.mesh.AnnounceChannel(ch)

	info := m.spawnFFmpegJob(ch, media.SourceSRT, "", srtURL, workDir, args)
	return &info, nil
}

// IngestHTTPPushSegment handles direct HTTP PUT segment ingest (e.g., from remote FFmpeg `-f hls -method PUT`).
func (m *Manager) IngestHTTPPushSegment(channelID, filename string, data []byte, contentType string) (*media.Segment, error) {
	ch, ok := m.store.GetChannel(channelID)
	if !ok {
		return nil, fmt.Errorf("channel %q not found", channelID)
	}

	if !ch.Live || ch.SourceType == media.SourceIdle {
		ch.SourceType = media.SourceHTTPPush
		ch.Live = true
		ch.OriginNodeID = m.cfg.NodeID
		if ch.StartedAt == 0 {
			ch.StartedAt = time.Now().UnixMilli()
		}
		ch = m.store.PutChannel(ch)
	}

	seq := parseSeq(filename, ch.LatestSeq+1)
	seg := &media.Segment{
		ChannelID:    channelID,
		Filename:     filename,
		Seq:          seq,
		Duration:     ch.SegmentDuration,
		ContentType:  contentType,
		Data:         data,
		CreatedAt:    time.Now().UnixMilli(),
		OriginNodeID: m.cfg.NodeID,
	}
	m.store.PutSegment(seg)
	playlist, _ := m.store.GetPlaylist(channelID)
	m.mesh.AnnounceSegment(ch, seg, playlist)
	return seg, nil
}

func (m *Manager) IngestHTTPPushPlaylist(channelID, content string) error {
	ch, ok := m.store.GetChannel(channelID)
	if !ok {
		return fmt.Errorf("channel %q not found", channelID)
	}
	if !ch.Live {
		ch.SourceType = media.SourceHTTPPush
		ch.Live = true
		ch.OriginNodeID = m.cfg.NodeID
		if ch.StartedAt == 0 {
			ch.StartedAt = time.Now().UnixMilli()
		}
		ch = m.store.PutChannel(ch)
		m.mesh.AnnounceChannel(ch)
	}
	m.store.PutPlaylist(channelID, content)
	return nil
}

func (m *Manager) Stop(channelID string) {
	m.mu.Lock()
	job, ok := m.jobs[channelID]
	if ok {
		delete(m.jobs, channelID)
	}
	m.mu.Unlock()

	if ok {
		job.cancel()
		select {
		case <-job.done:
		case <-time.After(3 * time.Second):
		}
	}

	if ch, exists := m.store.GetChannel(channelID); exists {
		ch.Live = false
		ch.SourceType = media.SourceIdle
		ch.CurrentAssetID = ""
		ch = m.store.PutChannel(ch)
		m.store.ClearChannelStream(channelID)
		m.mesh.AnnounceChannel(ch)
	}
}

// StopLocal cancels this node's ingest job for the channel without touching the
// channel state (used when another node takes the channel over).
func (m *Manager) StopLocal(channelID string) {
	m.mu.Lock()
	job, ok := m.jobs[channelID]
	if ok {
		delete(m.jobs, channelID)
	}
	m.mu.Unlock()
	if !ok {
		return
	}
	job.cancel()
	select {
	case <-job.done:
	case <-time.After(3 * time.Second):
	}
	m.store.ClearChannelLiveDir(channelID)
}

func (m *Manager) StopAll() {
	m.mu.Lock()
	ids := make([]string, 0, len(m.jobs))
	for id := range m.jobs {
		ids = append(ids, id)
	}
	m.mu.Unlock()
	for _, id := range ids {
		m.Stop(id)
	}
}

func (m *Manager) spawnFFmpegJob(ch *media.Channel, srcType media.SourceType, assetID, inputURL, workDir string, args []string) JobInfo {
	ctx, cancel := context.WithCancel(context.Background())
	job := &activeJob{
		info: JobInfo{
			ChannelID:  ch.ID,
			SourceType: srcType,
			AssetID:    assetID,
			InputURL:   inputURL,
			StartedAt:  time.Now().UnixMilli(),
			Running:    true,
		},
		cancel: cancel,
		done:   make(chan struct{}),
	}

	m.mu.Lock()
	m.jobs[ch.ID] = job
	m.mu.Unlock()

	go func() {
		defer close(job.done)
		defer cancel()

		watchDone := make(chan struct{})
		go func() {
			defer close(watchDone)
			m.watchHLSDir(ctx, ch.ID, workDir)
		}()

		cmd := exec.CommandContext(ctx, m.ffmpegPath, args...)
		cmd.Stdout = os.Stdout
		cmd.Stderr = os.Stderr
		log.Printf("[ingest:%s] starting ffmpeg: %s %s", ch.ID, m.ffmpegPath, strings.Join(args, " "))
		err := cmd.Run()

		cancel()
		<-watchDone

		m.mu.Lock()
		if current, ok := m.jobs[ch.ID]; ok && current == job {
			current.info.Running = false
			if err != nil && !errors.Is(err, context.Canceled) {
				current.info.LastError = err.Error()
				log.Printf("[ingest:%s] ffmpeg exited with error: %v", ch.ID, err)
			}
			delete(m.jobs, ch.ID)
		}
		m.mu.Unlock()

		if latest, exists := m.store.GetChannel(ch.ID); exists && latest.OriginNodeID == m.cfg.NodeID && latest.StartedAt == ch.StartedAt {
			latest.Live = false
			latest.SourceType = media.SourceIdle
			latest.CurrentAssetID = ""
			latest = m.store.PutChannel(latest)
			m.store.ClearChannelStream(ch.ID)
			m.mesh.AnnounceChannel(latest)
		}
	}()

	return job.info
}

func (m *Manager) watchHLSDir(ctx context.Context, channelID, workDir string) {
	seen := make(map[string]int64)
	var lastPlaylist string

	ticker := time.NewTicker(200 * time.Millisecond)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			playlistPath := filepath.Join(workDir, "index.m3u8")
			if rawPl, err := os.ReadFile(playlistPath); err == nil {
				pl := string(rawPl)
				if pl != "" && pl != lastPlaylist {
					lastPlaylist = pl
					m.store.PutPlaylist(channelID, pl)
				}
			}

			entries, err := os.ReadDir(workDir)
			if err != nil {
				continue
			}

			var newFiles []string
			for _, e := range entries {
				name := e.Name()
				if e.IsDir() || strings.HasSuffix(name, ".tmp") {
					continue
				}
				if !strings.HasSuffix(name, ".ts") && !strings.HasSuffix(name, ".m4s") {
					continue
				}
				info, err := e.Info()
				if err != nil || info.Size() == 0 {
					continue
				}
				if prevMod, ok := seen[name]; ok && prevMod == info.ModTime().UnixNano() {
					continue
				}
				seen[name] = info.ModTime().UnixNano()
				newFiles = append(newFiles, name)
			}

			sort.Strings(newFiles)
			ch, _ := m.store.GetChannel(channelID)
			durations := parsePlaylistDurations(lastPlaylist)

			for _, name := range newFiles {
				data, err := os.ReadFile(filepath.Join(workDir, name))
				if err != nil || len(data) == 0 {
					continue
				}
				seq := parseSeq(name, 0)
				dur := durations[name]
				if dur <= 0 {
					dur = 2.0
				}
				seg := &media.Segment{
					ChannelID:    channelID,
					Filename:     name,
					Seq:          seq,
					Duration:     dur,
					Data:         data,
					CreatedAt:    time.Now().UnixMilli(),
					OriginNodeID: m.cfg.NodeID,
				}
				m.store.PutSegment(seg)
				m.mesh.AnnounceSegment(ch, seg, lastPlaylist)
			}
		}
	}
}

func parseSeq(filename string, fallback int64) int64 {
	matches := seqRegex.FindStringSubmatch(filename)
	if len(matches) >= 2 {
		if n, err := strconv.ParseInt(matches[1], 10, 64); err == nil {
			return n
		}
	}
	return fallback
}

func parsePlaylistDurations(playlist string) map[string]float64 {
	out := make(map[string]float64)
	for _, item := range parseOrderedPlaylist(playlist) {
		out[item.filename] = item.duration
	}
	return out
}

type playlistSegmentItem struct {
	filename string
	duration float64
}

func parseOrderedPlaylist(playlist string) []playlistSegmentItem {
	if playlist == "" {
		return nil
	}
	lines := strings.Split(playlist, "\n")
	var out []playlistSegmentItem
	var pendingDur float64
	for _, raw := range lines {
		line := strings.TrimSpace(raw)
		if strings.HasPrefix(line, "#EXTINF:") {
			rest := strings.TrimPrefix(line, "#EXTINF:")
			if idx := strings.Index(rest, ","); idx >= 0 {
				rest = rest[:idx]
			}
			if d, err := strconv.ParseFloat(strings.TrimSpace(rest), 64); err == nil && d > 0 {
				pendingDur = d
			}
		} else if line != "" && !strings.HasPrefix(line, "#") {
			dur := pendingDur
			if dur <= 0 {
				dur = 2.0
			}
			out = append(out, playlistSegmentItem{
				filename: filepath.Base(line),
				duration: dur,
			})
			pendingDur = 0
		}
	}
	return out
}

func isVODCacheComplete(playlistPath string) bool {
	raw, err := os.ReadFile(playlistPath)
	if err != nil {
		return false
	}
	text := string(raw)
	return strings.Contains(text, "#EXT-X-ENDLIST") && len(parseOrderedPlaylist(text)) > 0
}
