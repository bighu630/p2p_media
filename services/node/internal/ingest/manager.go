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
	info   JobInfo
	cancel context.CancelFunc
	done   chan struct{}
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

type VODLiveOptions struct {
	AssetID   string `json:"assetId"`
	Loop      bool   `json:"loop"`
	Transcode bool   `json:"transcode"` // true = re-encode H.264/AAC for max browser compatibility
}

func (m *Manager) StartVODLive(channelID string, opts VODLiveOptions) (*JobInfo, error) {
	if !m.ffmpegAvailable {
		return nil, errors.New("ffmpeg is not installed on this backend node (install ffmpeg or use HTTP push ingest / Docker image)")
	}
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

	m.Stop(channelID)

	workDir := m.store.LiveDir(channelID)
	_ = os.RemoveAll(workDir)
	if err := os.MkdirAll(workDir, 0o755); err != nil {
		return nil, err
	}

	playlistPath := filepath.Join(workDir, "index.m3u8")
	segmentPattern := filepath.Join(workDir, "seg_%06d.ts")

	args := []string{"-hide_banner", "-loglevel", "warning", "-re"}
	if opts.Loop {
		args = append(args, "-stream_loop", "-1")
	}
	args = append(args, "-i", asset.Path)
	if opts.Transcode {
		args = append(args,
			"-c:v", "libx264", "-preset", "veryfast", "-tune", "zerolatency",
			"-g", "48", "-keyint_min", "48", "-sc_threshold", "0",
			"-c:a", "aac", "-b:a", "128k", "-ar", "48000",
		)
	} else {
		args = append(args, "-c:v", "copy", "-c:a", "aac", "-b:a", "128k")
	}
	args = append(args,
		"-f", "hls",
		"-hls_time", "2",
		"-hls_list_size", "8",
		"-hls_flags", "delete_segments+independent_segments+temp_file+omit_endlist",
		"-hls_segment_filename", segmentPattern,
		playlistPath,
	)

	ch.SourceType = media.SourceVODLive
	ch.Live = true
	ch.OriginNodeID = m.cfg.NodeID
	ch.CurrentAssetID = asset.ID
	ch.StartedAt = time.Now().UnixMilli()
	ch = m.store.PutChannel(ch)
	m.mesh.AnnounceChannel(ch)

	info := m.spawnFFmpegJob(ch, media.SourceVODLive, asset.ID, asset.OriginalName, workDir, args)
	return &info, nil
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
		"-hls_list_size", "8",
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
		"-hls_list_size", "8",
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

		if latest, exists := m.store.GetChannel(ch.ID); exists && latest.OriginNodeID == m.cfg.NodeID {
			latest.Live = false
			latest.SourceType = media.SourceIdle
			latest = m.store.PutChannel(latest)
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
	if playlist == "" {
		return out
	}
	lines := strings.Split(playlist, "\n")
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
			if pendingDur > 0 {
				out[filepath.Base(line)] = pendingDur
				pendingDur = 0
			}
		}
	}
	return out
}
