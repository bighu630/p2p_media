package media

import (
	"container/list"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type SourceType string

const (
	SourceIdle     SourceType = "idle"
	SourceVODLive  SourceType = "vod_live"
	SourceRTMP     SourceType = "rtmp"
	SourceSRT      SourceType = "srt"
	SourceHTTPPush SourceType = "http_push"
)

const (
	// DefaultLiveWindowSec keeps ~5 minutes of live segments for DVR / time-shift playback.
	DefaultLiveWindowSec = 300.0
	// DefaultMaxDiskCacheMB bounds on-disk segment cache on origin/hybrid nodes.
	DefaultMaxDiskCacheMB = 512
	// DefaultEdgeMaxDiskCacheMB bounds on-disk segment cache on edge nodes.
	DefaultEdgeMaxDiskCacheMB = 256
	// DefaultMaxVODCacheMB bounds inactive on-disk VOD slice caches.
	DefaultMaxVODCacheMB = 1024
	// MaxVODSegments caps VOD retention (~8 hours at 2s segments) to guard disk bounds.
	MaxVODSegments = 14400
)

type ScheduleStatus string

const (
	SchedulePending   ScheduleStatus = "pending"
	ScheduleTriggered ScheduleStatus = "triggered"
	ScheduleFailed    ScheduleStatus = "failed"
)

type ScheduleSummary struct {
	ID         string     `json:"id"`
	Title      string     `json:"title,omitempty"`
	SourceType SourceType `json:"sourceType"`
	AssetName  string     `json:"assetName,omitempty"`
	StartAt    int64      `json:"startAt"`
}

type Schedule struct {
	ID          string         `json:"id"`
	ChannelID   string         `json:"channelId"`
	Title       string         `json:"title,omitempty"`
	SourceType  SourceType     `json:"sourceType"`
	AssetID     string         `json:"assetId,omitempty"`
	AssetName   string         `json:"assetName,omitempty"`
	Loop        bool           `json:"loop"`
	Transcode   bool           `json:"transcode"`
	Port        int            `json:"port,omitempty"`
	StartAt     int64          `json:"startAt"`
	Status      ScheduleStatus `json:"status"`
	Error       string         `json:"error,omitempty"`
	CreatedAt   int64          `json:"createdAt"`
	TriggeredAt int64          `json:"triggeredAt,omitempty"`
}

func (sc *Schedule) Summary() *ScheduleSummary {
	if sc == nil {
		return nil
	}
	return &ScheduleSummary{
		ID:         sc.ID,
		Title:      sc.Title,
		SourceType: sc.SourceType,
		AssetName:  sc.AssetName,
		StartAt:    sc.StartAt,
	}
}

type Channel struct {
	ID              string           `json:"id"`
	Name            string           `json:"name"`
	Description     string           `json:"description"`
	SourceType      SourceType       `json:"sourceType"`
	Live            bool             `json:"live"`
	OriginNodeID    string           `json:"originNodeId"`
	CurrentAssetID  string           `json:"currentAssetId,omitempty"`
	StreamKey       string           `json:"streamKey,omitempty"`
	StartedAt       int64            `json:"startedAt,omitempty"`
	UpdatedAt       int64            `json:"updatedAt"`
	LatestSeq       int64            `json:"latestSeq"`
	SegmentDuration float64          `json:"segmentDuration"`
	NextSchedule    *ScheduleSummary `json:"nextSchedule,omitempty"`
}

// PublicChannel hides the sensitive StreamKey for viewer-facing endpoints.
type PublicChannel struct {
	ID              string           `json:"id"`
	Name            string           `json:"name"`
	Description     string           `json:"description"`
	SourceType      SourceType       `json:"sourceType"`
	Live            bool             `json:"live"`
	OriginNodeID    string           `json:"originNodeId"`
	CurrentAssetID  string           `json:"currentAssetId,omitempty"`
	StartedAt       int64            `json:"startedAt,omitempty"`
	UpdatedAt       int64            `json:"updatedAt"`
	LatestSeq       int64            `json:"latestSeq"`
	SegmentDuration float64          `json:"segmentDuration"`
	NextSchedule    *ScheduleSummary `json:"nextSchedule,omitempty"`
}

func (c *Channel) Public() PublicChannel {
	var next *ScheduleSummary
	if c.NextSchedule != nil {
		cp := *c.NextSchedule
		next = &cp
	}
	return PublicChannel{
		ID:              c.ID,
		Name:            c.Name,
		Description:     c.Description,
		SourceType:      c.SourceType,
		Live:            c.Live,
		OriginNodeID:    c.OriginNodeID,
		CurrentAssetID:  c.CurrentAssetID,
		StartedAt:       c.StartedAt,
		UpdatedAt:       c.UpdatedAt,
		LatestSeq:       c.LatestSeq,
		SegmentDuration: c.SegmentDuration,
		NextSchedule:    next,
	}
}

type Asset struct {
	ID           string `json:"id"`
	Filename     string `json:"filename"`
	OriginalName string `json:"originalName"`
	Size         int64  `json:"size"`
	UploadedAt   int64  `json:"uploadedAt"`
	NodeID       string `json:"nodeId"`
	Path         string `json:"-"`
}

type Segment struct {
	ChannelID     string
	Filename      string
	Seq           int64
	Duration      float64
	MediaStartSec float64
	ContentType   string
	Data          []byte
	CreatedAt     int64
	OriginNodeID  string
	FetchedViaP2P bool
}

type SegmentInfo struct {
	Filename      string  `json:"filename"`
	Seq           int64   `json:"seq"`
	Duration      float64 `json:"duration"`
	Size          int     `json:"size"`
	MediaStartSec float64 `json:"mediaStartSec"`
	CreatedAt     int64   `json:"createdAt"`
}

type ChannelSegments struct {
	ChannelID       string        `json:"channelId"`
	SourceType      SourceType    `json:"sourceType"`
	Live            bool          `json:"live"`
	Epoch           int64         `json:"epoch"`
	SegmentDuration float64       `json:"segmentDuration"`
	WindowStartSec  float64       `json:"windowStartSec"`
	WindowEndSec    float64       `json:"windowEndSec"`
	TotalSegments   int           `json:"totalSegments"`
	Segments        []SegmentInfo `json:"segments"`
}

type SegmentMeta struct {
	ChannelID     string  `json:"channelId"`
	Filename      string  `json:"filename"`
	Seq           int64   `json:"seq"`
	Duration      float64 `json:"duration"`
	MediaStartSec float64 `json:"mediaStartSec"`
	Size          int     `json:"size"`
	OriginNodeID  string  `json:"originNodeId"`
	Playlist      string  `json:"playlist,omitempty"`
}

type StatsSnapshot struct {
	OriginBytes        int64 `json:"originBytes"`
	P2PReceivedBytes   int64 `json:"p2pReceivedBytes"`
	P2PSentBytes       int64 `json:"p2pSentBytes"`
	HTTPServedBytes    int64 `json:"httpServedBytes"`
	CacheHits          int64 `json:"cacheHits"`
	CacheMisses        int64 `json:"cacheMisses"`
	CachedSegments     int   `json:"cachedSegments"`
	CacheUsedBytes     int64 `json:"cacheUsedBytes"`
	CacheMaxBytes      int64 `json:"cacheMaxBytes"`
	DiskCacheUsedBytes int64 `json:"diskCacheUsedBytes"`
	DiskCacheMaxBytes  int64 `json:"diskCacheMaxBytes"`
}

type lruEntry struct {
	key string
	seg *Segment
}

type diskEntry struct {
	key       string
	channelID string
	filename  string
	path      string
	size      int64
}

type playlistRecord struct {
	content   string
	updatedAt int64
}

type persistedMeta struct {
	Channels  map[string]*Channel  `json:"channels"`
	Assets    map[string]*Asset    `json:"assets"`
	Schedules map[string]*Schedule `json:"schedules,omitempty"`
}

type Store struct {
	mu               sync.RWMutex
	nodeID           string
	role             string // origin | edge | hybrid — edge nodes never own channels
	dataDir          string
	maxCacheBytes    int64
	maxDiskBytes     int64
	maxVODCacheBytes int64
	liveWindowSec    float64
	cacheUsed        int64
	diskUsed         int64

	channels         map[string]*Channel
	assets           map[string]*Asset
	schedules        map[string]*Schedule
	playlists        map[string]*playlistRecord
	channelTimeline  map[string][]*SegmentInfo // full retained timeline (live DVR / full VOD)
	lastViewerAccess map[string]int64          // channelID -> last viewer request timestamp (ms)
	channelEpochGen  map[string]uint64         // incremented on channel reset to reject stale disk writes

	lruList  *list.List
	lruMap   map[string]*list.Element
	diskList *list.List
	diskMap  map[string]*list.Element

	originBytes      atomic.Int64
	p2pReceivedBytes atomic.Int64
	p2pSentBytes     atomic.Int64
	httpServedBytes  atomic.Int64
	cacheHits        atomic.Int64
	cacheMisses      atomic.Int64
}

func NewStore(nodeID, role, dataDir string, maxCacheMB int) (*Store, error) {
	if err := os.MkdirAll(filepath.Join(dataDir, "assets"), 0o755); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Join(dataDir, "live"), 0o755); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Join(dataDir, "segments"), 0o755); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Join(dataDir, "vod-cache"), 0o755); err != nil {
		return nil, err
	}

	maxBytes := int64(maxCacheMB) * 1024 * 1024
	if maxBytes <= 0 {
		maxBytes = 256 * 1024 * 1024
	}
	defaultDiskMB := DefaultMaxDiskCacheMB
	if role == "edge" {
		defaultDiskMB = DefaultEdgeMaxDiskCacheMB
	}

	s := &Store{
		nodeID:           nodeID,
		role:             role,
		dataDir:          dataDir,
		maxCacheBytes:    maxBytes,
		maxDiskBytes:     int64(defaultDiskMB) * 1024 * 1024,
		maxVODCacheBytes: int64(DefaultMaxVODCacheMB) * 1024 * 1024,
		liveWindowSec:    DefaultLiveWindowSec,
		channels:         make(map[string]*Channel),
		assets:           make(map[string]*Asset),
		schedules:        make(map[string]*Schedule),
		playlists:        make(map[string]*playlistRecord),
		channelTimeline:  make(map[string][]*SegmentInfo),
		lastViewerAccess: make(map[string]int64),
		channelEpochGen:  make(map[string]uint64),
		lruList:          list.New(),
		lruMap:           make(map[string]*list.Element),
		diskList:         list.New(),
		diskMap:          make(map[string]*list.Element),
	}

	s.loadMeta()

	// Ensure a default cinema room always exists for quick out-of-the-box onboarding.
	// Edge nodes never own channels: they mirror whatever the origin nodes gossip,
	// otherwise their local placeholder would win last-writer-wins merges and mask
	// the origin's live state.
	if role != "edge" {
		if _, ok := s.channels["cinema-1"]; !ok {
			s.channels["cinema-1"] = &Channel{
				ID:              "cinema-1",
				Name:            "1号放映厅 · 经典影院",
				Description:     "P2P 分布式同步观影主频道，支持上传影片定时直播或 OBS 推流",
				SourceType:      SourceIdle,
				Live:            false,
				OriginNodeID:    nodeID,
				StreamKey:       "live-" + randomHex(8),
				UpdatedAt:       time.Now().UnixMilli(),
				SegmentDuration: 2.0,
			}
			_ = s.saveMetaLocked()
		}
	}

	s.cleanupOnStartup()

	return s, nil
}

// SetLiveWindowSec overrides the live DVR retention window (useful in tests or custom deployments).
func (s *Store) SetLiveWindowSec(sec float64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if sec > 0 {
		s.liveWindowSec = sec
	}
}

// SetMaxDiskCacheBytes sets the maximum on-disk segment cache size in bytes (0 = RAM-only).
func (s *Store) SetMaxDiskCacheBytes(maxBytes int64) {
	if maxBytes < 0 {
		maxBytes = 0
	}
	s.mu.Lock()
	s.maxDiskBytes = maxBytes
	toRemove := s.evictDiskOverQuotaLocked()
	s.mu.Unlock()
	for _, p := range toRemove {
		_ = os.Remove(p)
	}
}

// SetMaxVODCacheBytes sets the maximum on-disk size for inactive VOD slice caches in bytes.
func (s *Store) SetMaxVODCacheBytes(maxBytes int64) {
	if maxBytes < 0 {
		maxBytes = 0
	}
	s.mu.Lock()
	s.maxVODCacheBytes = maxBytes
	s.mu.Unlock()
}

func (s *Store) DataDir() string {
	return s.dataDir
}

func (s *Store) AssetsDir() string {
	return filepath.Join(s.dataDir, "assets")
}

func (s *Store) LiveDir(channelID string) string {
	return filepath.Join(s.dataDir, "live", sanitizeID(channelID))
}

func (s *Store) VODCacheKey(assetID, variant string) string {
	return sanitizeID(assetID) + "-" + sanitizeID(variant)
}

func (s *Store) VODCacheDir(assetID, variant string) string {
	return filepath.Join(s.dataDir, "vod-cache", s.VODCacheKey(assetID, variant))
}

// ClearChannelLiveDir removes the temporary FFmpeg live workdir for a channel.
func (s *Store) ClearChannelLiveDir(channelID string) {
	_ = os.RemoveAll(s.LiveDir(channelID))
}

func (s *Store) ClearAssetCache(assetID string) {
	prefix := sanitizeID(assetID) + "-"
	cacheRoot := filepath.Join(s.dataDir, "vod-cache")
	entries, err := os.ReadDir(cacheRoot)
	if err != nil {
		return
	}
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), prefix) {
			_ = os.RemoveAll(filepath.Join(cacheRoot, e.Name()))
		}
	}
}

// TouchChannelViewer records recent viewer activity on this node for demand-driven P2P prefetching.
func (s *Store) TouchChannelViewer(channelID string) {
	s.mu.Lock()
	s.lastViewerAccess[channelID] = time.Now().UnixMilli()
	s.mu.Unlock()
}

// HasActiveViewers reports whether any viewer accessed channelID on this node within the given window.
func (s *Store) HasActiveViewers(channelID string, within time.Duration) bool {
	s.mu.RLock()
	last := s.lastViewerAccess[channelID]
	s.mu.RUnlock()
	if last == 0 {
		return false
	}
	return time.Since(time.UnixMilli(last)) <= within
}

func (s *Store) SegmentsDir(channelID string) string {
	return filepath.Join(s.dataDir, "segments", sanitizeID(channelID))
}

func (s *Store) PutChannel(ch *Channel) *Channel {
	s.mu.Lock()
	defer s.mu.Unlock()

	if ch.ID == "" {
		ch.ID = "ch-" + randomHex(4)
	}
	ch.ID = sanitizeID(ch.ID)
	if ch.SegmentDuration <= 0 {
		ch.SegmentDuration = 2.0
	}
	if ch.StreamKey == "" {
		if existing, ok := s.channels[ch.ID]; ok && existing.StreamKey != "" {
			ch.StreamKey = existing.StreamKey
		} else {
			ch.StreamKey = "live-" + randomHex(8)
		}
	}
	if ch.OriginNodeID == "" {
		ch.OriginNodeID = s.nodeID
	}
	// A new broadcast epoch starts whenever a channel goes from idle to live:
	// drop segments cached from the previous run.
	if prev, ok := s.channels[ch.ID]; ok && ch.Live && !prev.Live {
		s.clearChannelSegmentsLocked(ch.ID)
	}
	ch.UpdatedAt = time.Now().UnixMilli()

	copied := *ch
	s.channels[ch.ID] = &copied
	s.refreshChannelNextScheduleLocked(ch.ID)
	out := *s.channels[ch.ID]
	_ = s.saveMetaLocked()
	return &out
}

// MergeRemoteChannel updates local view of a channel learned via backend P2P gossip.
func (s *Store) MergeRemoteChannel(ch *Channel) bool {
	if ch == nil || ch.ID == "" {
		return false
	}
	// A node is authoritative for the channels it originates: ignore anything the
	// mesh echoes back about our own channel (otherwise an edge holding the live
	// copy resurrects a room that the admin just stopped).
	if ch.OriginNodeID == s.nodeID {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	existing, ok := s.channels[ch.ID]
	if ok {
		if existing.OriginNodeID != ch.OriginNodeID && !ch.Live {
			// Only the channel's origin node may take its room offline.
			return false
		}
		if ch.UpdatedAt < existing.UpdatedAt {
			return false // stale gossip overtaken by newer state
		}
		if ch.UpdatedAt == existing.UpdatedAt && ch.Live == existing.Live && ch.StartedAt == existing.StartedAt {
			return false
		}
	}
	copied := *ch
	// The origin restarted its broadcast (fresh StartedAt): cached segments are
	// from the previous run and their filenames will be reused, so drop them.
	if ok && ch.Live && existing.StartedAt != ch.StartedAt {
		s.clearChannelSegmentsLocked(ch.ID)
	}
	// The origin stopped the room: drop the mirrored stream as well.
	if ok && !ch.Live && existing.Live {
		s.clearChannelSegmentsLocked(ch.ID)
	}
	// Never overwrite our local stream key with an empty key from gossip
	if copied.StreamKey == "" && ok {
		copied.StreamKey = existing.StreamKey
	}
	s.channels[ch.ID] = &copied
	return true
}

func (s *Store) GetChannel(id string) (*Channel, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	ch, ok := s.channels[id]
	if !ok {
		return nil, false
	}
	copied := *ch
	return &copied, true
}

func (s *Store) DeleteChannel(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.channels[id]; !ok {
		return false
	}
	s.clearChannelSegmentsLocked(id)
	delete(s.channels, id)
	_ = s.saveMetaLocked()
	return true
}

func (s *Store) ListChannels() []*Channel {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]*Channel, 0, len(s.channels))
	for _, ch := range s.channels {
		copied := *ch
		out = append(out, &copied)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Live != out[j].Live {
			return out[i].Live
		}
		return out[i].ID < out[j].ID
	})
	return out
}

func (s *Store) ListPublicChannels() []PublicChannel {
	chs := s.ListChannels()
	out := make([]PublicChannel, 0, len(chs))
	for _, ch := range chs {
		out = append(out, ch.Public())
	}
	return out
}

func (s *Store) AddAsset(a *Asset) *Asset {
	s.mu.Lock()
	defer s.mu.Unlock()
	if a.ID == "" {
		a.ID = "asset-" + randomHex(6)
	}
	if a.UploadedAt == 0 {
		a.UploadedAt = time.Now().UnixMilli()
	}
	if a.NodeID == "" {
		a.NodeID = s.nodeID
	}
	copied := *a
	s.assets[a.ID] = &copied
	_ = s.saveMetaLocked()
	return &copied
}

func (s *Store) GetAsset(id string) (*Asset, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	a, ok := s.assets[id]
	if !ok {
		return nil, false
	}
	copied := *a
	return &copied, true
}

func (s *Store) ListAssets() []*Asset {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]*Asset, 0, len(s.assets))
	for _, a := range s.assets {
		copied := *a
		out = append(out, &copied)
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].UploadedAt > out[j].UploadedAt
	})
	return out
}

func (s *Store) DeleteAsset(id string) (*Asset, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	a, ok := s.assets[id]
	if !ok {
		return nil, false
	}
	delete(s.assets, id)
	_ = s.saveMetaLocked()
	return a, true
}

func (s *Store) AddSchedule(sc *Schedule) (*Schedule, *Channel) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if sc.ID == "" {
		sc.ID = "sched-" + randomHex(5)
	}
	if sc.CreatedAt == 0 {
		sc.CreatedAt = time.Now().UnixMilli()
	}
	if sc.Status == "" {
		sc.Status = SchedulePending
	}
	cp := *sc
	s.schedules[cp.ID] = &cp
	s.refreshChannelNextScheduleLocked(cp.ChannelID)
	_ = s.saveMetaLocked()

	var updatedCh *Channel
	if ch, ok := s.channels[cp.ChannelID]; ok {
		chCopy := *ch
		updatedCh = &chCopy
	}
	return &cp, updatedCh
}

func (s *Store) GetSchedule(id string) (*Schedule, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	sc, ok := s.schedules[id]
	if !ok {
		return nil, false
	}
	cp := *sc
	return &cp, true
}

func (s *Store) ListSchedules(channelID string) []*Schedule {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]*Schedule, 0, len(s.schedules))
	for _, sc := range s.schedules {
		if channelID != "" && sc.ChannelID != channelID {
			continue
		}
		cp := *sc
		out = append(out, &cp)
	}
	sort.Slice(out, func(i, j int) bool {
		pi := out[i].Status == SchedulePending
		pj := out[j].Status == SchedulePending
		if pi != pj {
			return pi
		}
		if pi {
			return out[i].StartAt < out[j].StartAt
		}
		return out[i].StartAt > out[j].StartAt
	})
	return out
}

func (s *Store) DeleteSchedule(id string) (*Schedule, *Channel, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	sc, ok := s.schedules[id]
	if !ok {
		return nil, nil, false
	}
	delete(s.schedules, id)
	s.refreshChannelNextScheduleLocked(sc.ChannelID)
	_ = s.saveMetaLocked()

	var updatedCh *Channel
	if ch, exists := s.channels[sc.ChannelID]; exists {
		chCopy := *ch
		updatedCh = &chCopy
	}
	cp := *sc
	return &cp, updatedCh, true
}

func (s *Store) ListDueSchedules(nowMs int64) []*Schedule {
	s.mu.RLock()
	defer s.mu.RUnlock()
	var due []*Schedule
	for _, sc := range s.schedules {
		if sc.Status == SchedulePending && sc.StartAt <= nowMs {
			cp := *sc
			due = append(due, &cp)
		}
	}
	sort.Slice(due, func(i, j int) bool {
		return due[i].StartAt < due[j].StartAt
	})
	return due
}

func (s *Store) UpdateScheduleResult(id string, status ScheduleStatus, errMsg string) (*Schedule, *Channel) {
	s.mu.Lock()
	defer s.mu.Unlock()
	sc, ok := s.schedules[id]
	if !ok {
		return nil, nil
	}
	sc.Status = status
	sc.Error = errMsg
	if status == ScheduleTriggered {
		sc.TriggeredAt = time.Now().UnixMilli()
	}
	s.refreshChannelNextScheduleLocked(sc.ChannelID)
	_ = s.saveMetaLocked()

	var updatedCh *Channel
	if ch, exists := s.channels[sc.ChannelID]; exists {
		chCopy := *ch
		updatedCh = &chCopy
	}
	cp := *sc
	return &cp, updatedCh
}

func (s *Store) refreshChannelNextScheduleLocked(channelID string) {
	ch, ok := s.channels[channelID]
	if !ok {
		return
	}
	var earliest *Schedule
	for _, sc := range s.schedules {
		if sc.ChannelID != channelID || sc.Status != SchedulePending {
			continue
		}
		if earliest == nil || sc.StartAt < earliest.StartAt {
			earliest = sc
		}
	}
	prevID := ""
	if ch.NextSchedule != nil {
		prevID = ch.NextSchedule.ID
	}
	nextID := ""
	if earliest != nil {
		ch.NextSchedule = earliest.Summary()
		nextID = earliest.ID
	} else {
		ch.NextSchedule = nil
	}
	if prevID != nextID {
		ch.UpdatedAt = time.Now().UnixMilli()
	}
}

func segmentKey(channelID, filename string) string {
	return channelID + "/" + filename
}

// RegisterDiskSegment indexes a segment file already on disk (e.g. from single-pass VOD slicing)
// into SegmentsDir via hardlink/copy and updates the channel timeline without evicting hot RAM LRU.
func (s *Store) RegisterDiskSegment(channelID, filename, srcPath string, seq int64, duration, mediaStartSec float64, size int) error {
	segDir := s.SegmentsDir(channelID)
	if err := os.MkdirAll(segDir, 0o755); err != nil {
		return err
	}
	dstPath := filepath.Join(segDir, filepath.Base(filename))
	if _, err := os.Stat(dstPath); err != nil {
		// Try zero-copy hardlink first; fall back to file copy across filesystems
		if linkErr := os.Link(srcPath, dstPath); linkErr != nil {
			raw, readErr := os.ReadFile(srcPath)
			if readErr != nil {
				return readErr
			}
			tmpPath := dstPath + ".tmp"
			if writeErr := os.WriteFile(tmpPath, raw, 0o644); writeErr != nil {
				return writeErr
			}
			if renErr := os.Rename(tmpPath, dstPath); renErr != nil {
				return renErr
			}
		}
	}

	if duration <= 0 {
		duration = 2.0
	}
	now := time.Now().UnixMilli()

	s.mu.Lock()
	defer s.mu.Unlock()

	timeline := s.channelTimeline[channelID]
	replaced := false
	for i, existing := range timeline {
		if existing.Filename == filename {
			timeline[i] = &SegmentInfo{
				Filename:      filename,
				Seq:           seq,
				Duration:      duration,
				Size:          size,
				MediaStartSec: mediaStartSec,
				CreatedAt:     now,
			}
			replaced = true
			break
		}
	}
	if !replaced {
		timeline = append(timeline, &SegmentInfo{
			Filename:      filename,
			Seq:           seq,
			Duration:      duration,
			Size:          size,
			MediaStartSec: mediaStartSec,
			CreatedAt:     now,
		})
		if len(timeline) >= 2 && timeline[len(timeline)-2].Seq > seq {
			sort.Slice(timeline, func(i, j int) bool {
				return timeline[i].Seq < timeline[j].Seq
			})
		}
	}
	s.channelTimeline[channelID] = timeline
	s.originBytes.Add(int64(size))
	return nil
}

func (s *Store) PutSegment(seg *Segment) {
	if seg.CreatedAt == 0 {
		seg.CreatedAt = time.Now().UnixMilli()
	}
	if seg.Duration <= 0 {
		seg.Duration = 2.0
	}
	if seg.ContentType == "" {
		seg.ContentType = inferSegmentContentType(seg.Filename)
	}

	size := int64(len(seg.Data))
	s.mu.RLock()
	maxDisk := s.maxDiskBytes
	epochGen := s.channelEpochGen[seg.ChannelID]
	s.mu.RUnlock()

	// Persist segment bytes to disk outside the memory lock when within disk quota,
	// so older segments remain retrievable for DVR playback after RAM LRU eviction.
	segDir := s.SegmentsDir(seg.ChannelID)
	diskPath := filepath.Join(segDir, filepath.Base(seg.Filename))
	wroteToDisk := false
	if maxDisk > 0 && size > 0 && size <= maxDisk {
		if err := os.MkdirAll(segDir, 0o755); err == nil {
			tmpPath := diskPath + ".tmp." + randomHex(4)
			if err := os.WriteFile(tmpPath, seg.Data, 0o644); err == nil {
				if err := os.Rename(tmpPath, diskPath); err == nil {
					wroteToDisk = true
				} else {
					_ = os.Remove(tmpPath)
				}
			} else {
				_ = os.Remove(tmpPath)
			}
		}
	}

	s.mu.Lock()
	if wroteToDisk && s.channelEpochGen[seg.ChannelID] != epochGen {
		// Channel was cleared/restarted while writing to disk; discard stale file.
		s.mu.Unlock()
		_ = os.Remove(diskPath)
		return
	}

	var filesToRemove []string
	var pathsToRemove []string

	key := segmentKey(seg.ChannelID, seg.Filename)

	s.putMemoryLRULocked(key, seg)
	if wroteToDisk {
		pathsToRemove = append(pathsToRemove, s.putDiskLRULocked(seg.ChannelID, seg.Filename, diskPath, size)...)
	}

	// Upsert into ordered channel timeline and compute canonical MediaStartSec.
	timeline := s.channelTimeline[seg.ChannelID]
	replaced := false
	for i, existing := range timeline {
		if existing.Filename == seg.Filename {
			if seg.MediaStartSec == 0 && existing.MediaStartSec > 0 {
				seg.MediaStartSec = existing.MediaStartSec
			}
			timeline[i] = &SegmentInfo{
				Filename:      seg.Filename,
				Seq:           seg.Seq,
				Duration:      seg.Duration,
				Size:          len(seg.Data),
				MediaStartSec: seg.MediaStartSec,
				CreatedAt:     seg.CreatedAt,
			}
			replaced = true
			break
		}
	}
	if !replaced {
		if seg.MediaStartSec == 0 && seg.Seq > 0 {
			if n := len(timeline); n > 0 && timeline[n-1].Seq == seg.Seq-1 {
				seg.MediaStartSec = timeline[n-1].MediaStartSec + timeline[n-1].Duration
			} else {
				seg.MediaStartSec = float64(seg.Seq) * seg.Duration
			}
		}
		info := &SegmentInfo{
			Filename:      seg.Filename,
			Seq:           seg.Seq,
			Duration:      seg.Duration,
			Size:          len(seg.Data),
			MediaStartSec: seg.MediaStartSec,
			CreatedAt:     seg.CreatedAt,
		}
		timeline = append(timeline, info)
		if len(timeline) >= 2 && timeline[len(timeline)-2].Seq > info.Seq {
			sort.Slice(timeline, func(i, j int) bool {
				return timeline[i].Seq < timeline[j].Seq
			})
		}
	}

	// Enforce retention policy:
	// - VOD-to-Live keeps all segments from 00:00 (capped at MaxVODSegments).
	// - Live streams (RTMP / SRT / HTTP Push) retain a sliding window of ~10 minutes.
	isVOD := false
	if ch, ok := s.channels[seg.ChannelID]; ok {
		if seg.Seq > ch.LatestSeq {
			ch.LatestSeq = seg.Seq
		}
		ch.UpdatedAt = time.Now().UnixMilli()
		isVOD = ch.SourceType == SourceVODLive
	}

	if isVOD {
		for len(timeline) > MaxVODSegments {
			evicted := timeline[0]
			timeline = timeline[1:]
			filesToRemove = append(filesToRemove, evicted.Filename)
		}
	} else {
		var totalDur float64
		for _, item := range timeline {
			totalDur += item.Duration
		}
		// Keep a small buffer above liveWindowSec so viewers always have full 10 minutes
		limitSec := s.liveWindowSec + 10.0
		for len(timeline) > 1 && totalDur-timeline[0].Duration >= limitSec {
			evicted := timeline[0]
			totalDur -= evicted.Duration
			timeline = timeline[1:]
			filesToRemove = append(filesToRemove, evicted.Filename)
		}
	}
	s.channelTimeline[seg.ChannelID] = timeline

	// Drop evicted files from RAM and disk LRU as well
	for _, fn := range filesToRemove {
		evKey := segmentKey(seg.ChannelID, fn)
		if elem, ok := s.lruMap[evKey]; ok {
			entry := elem.Value.(*lruEntry)
			s.lruList.Remove(elem)
			delete(s.lruMap, evKey)
			s.cacheUsed -= int64(len(entry.seg.Data))
		}
		if p, ok := s.removeDiskLRULocked(evKey); ok {
			pathsToRemove = append(pathsToRemove, p)
		} else {
			pathsToRemove = append(pathsToRemove, filepath.Join(segDir, filepath.Base(fn)))
		}
	}
	s.mu.Unlock()

	// Remove expired or quota-evicted segments from disk outside lock
	for _, p := range pathsToRemove {
		_ = os.Remove(p)
	}

	if seg.FetchedViaP2P {
		s.p2pReceivedBytes.Add(size)
	} else {
		s.originBytes.Add(size)
	}
}

func (s *Store) putDiskLRULocked(channelID, filename, path string, size int64) []string {
	key := segmentKey(channelID, filename)
	if elem, exists := s.diskMap[key]; exists {
		entry := elem.Value.(*diskEntry)
		s.diskUsed -= entry.size
		entry.size = size
		entry.path = path
		s.diskList.MoveToFront(elem)
		s.diskUsed += size
	} else {
		elem := s.diskList.PushFront(&diskEntry{
			key:       key,
			channelID: channelID,
			filename:  filename,
			path:      path,
			size:      size,
		})
		s.diskMap[key] = elem
		s.diskUsed += size
	}
	return s.evictDiskOverQuotaLocked()
}

func (s *Store) removeDiskLRULocked(key string) (string, bool) {
	elem, ok := s.diskMap[key]
	if !ok {
		return "", false
	}
	entry := elem.Value.(*diskEntry)
	s.diskList.Remove(elem)
	delete(s.diskMap, key)
	s.diskUsed -= entry.size
	if s.diskUsed < 0 {
		s.diskUsed = 0
	}
	return entry.path, true
}

func (s *Store) evictDiskOverQuotaLocked() []string {
	var removed []string
	for s.diskUsed > s.maxDiskBytes && s.diskList.Len() > 0 {
		back := s.diskList.Back()
		if back == nil {
			break
		}
		entry := back.Value.(*diskEntry)
		s.diskList.Remove(back)
		delete(s.diskMap, entry.key)
		s.diskUsed -= entry.size
		if s.diskUsed < 0 {
			s.diskUsed = 0
		}
		removed = append(removed, entry.path)

		// If this node is the live origin and the segment is no longer in RAM either,
		// drop it from timeline so dvr.m3u8 will not reference a deleted segment.
		if _, inRAM := s.lruMap[entry.key]; !inRAM {
			if ch, ok := s.channels[entry.channelID]; ok && ch.OriginNodeID == s.nodeID && ch.SourceType != SourceVODLive {
				s.removeFromTimelineLocked(entry.channelID, entry.filename)
			}
		}
	}
	return removed
}

func (s *Store) removeFromTimelineLocked(channelID, filename string) {
	tl := s.channelTimeline[channelID]
	for i, item := range tl {
		if item.Filename == filename {
			s.channelTimeline[channelID] = append(tl[:i], tl[i+1:]...)
			return
		}
	}
}

func (s *Store) putMemoryLRULocked(key string, seg *Segment) {
	size := int64(len(seg.Data))
	if elem, exists := s.lruMap[key]; exists {
		old := elem.Value.(*lruEntry).seg
		s.cacheUsed -= int64(len(old.Data))
		elem.Value.(*lruEntry).seg = seg
		s.lruList.MoveToFront(elem)
		s.cacheUsed += size
	} else {
		elem := s.lruList.PushFront(&lruEntry{key: key, seg: seg})
		s.lruMap[key] = elem
		s.cacheUsed += size
	}

	for s.cacheUsed > s.maxCacheBytes && s.lruList.Len() > 1 {
		back := s.lruList.Back()
		if back == nil {
			break
		}
		entry := back.Value.(*lruEntry)
		s.lruList.Remove(back)
		delete(s.lruMap, entry.key)
		s.cacheUsed -= int64(len(entry.seg.Data))
	}
}

func (s *Store) GetSegment(channelID, filename string) (*Segment, bool) {
	key := segmentKey(channelID, filename)

	s.mu.Lock()
	if elem, ok := s.lruMap[key]; ok {
		s.lruList.MoveToFront(elem)
		seg := elem.Value.(*lruEntry).seg
		s.mu.Unlock()
		s.cacheHits.Add(1)
		return seg, true
	}

	// Capture metadata if known before reading from disk outside lock
	var info *SegmentInfo
	for _, item := range s.channelTimeline[channelID] {
		if item.Filename == filename {
			cp := *item
			info = &cp
			break
		}
	}
	s.mu.Unlock()

	// Fallback to local disk persistence (retained 10-min live / full VOD segments)
	diskPath := filepath.Join(s.SegmentsDir(channelID), filepath.Base(filename))
	data, err := os.ReadFile(diskPath)
	if err != nil || len(data) == 0 {
		s.cacheMisses.Add(1)
		return nil, false
	}

	seg := &Segment{
		ChannelID:   channelID,
		Filename:    filename,
		Duration:    2.0,
		ContentType: inferSegmentContentType(filename),
		Data:        data,
		CreatedAt:   time.Now().UnixMilli(),
	}
	if info != nil {
		seg.Seq = info.Seq
		seg.Duration = info.Duration
		seg.MediaStartSec = info.MediaStartSec
		seg.CreatedAt = info.CreatedAt
	}

	s.mu.Lock()
	s.putMemoryLRULocked(key, seg)
	if elem, ok := s.diskMap[key]; ok {
		s.diskList.MoveToFront(elem)
	}
	s.mu.Unlock()

	s.cacheHits.Add(1)
	return seg, true
}

func (s *Store) HasSegment(channelID, filename string) bool {
	s.mu.RLock()
	_, inMem := s.lruMap[segmentKey(channelID, filename)]
	s.mu.RUnlock()
	if inMem {
		return true
	}
	diskPath := filepath.Join(s.SegmentsDir(channelID), filepath.Base(filename))
	if st, err := os.Stat(diskPath); err == nil && st.Size() > 0 {
		return true
	}
	return false
}

func (s *Store) PutPlaylist(channelID, content string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.playlists[channelID] = &playlistRecord{
		content:   content,
		updatedAt: time.Now().UnixMilli(),
	}
}

func (s *Store) GetPlaylist(channelID string) (string, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	if rec, ok := s.playlists[channelID]; ok && rec.content != "" {
		return rec.content, true
	}

	// Synthesize a standard live HLS playlist from latest 8 segments of timeline
	timeline := s.channelTimeline[channelID]
	if len(timeline) == 0 {
		return "", false
	}
	start := 0
	if len(timeline) > 15 {
		start = len(timeline) - 15
	}
	return buildHLSPlaylist(timeline[start:]), true
}

// GetDVRPlaylist builds an HLS playlist spanning every retained segment of the channel
// (00:00..now for VOD-to-Live, or ~10 minutes..now for RTMP/SRT/HTTP live streams).
func (s *Store) GetDVRPlaylist(channelID string) (string, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	timeline := s.channelTimeline[channelID]
	if len(timeline) == 0 {
		return "", false
	}
	return buildHLSPlaylist(timeline), true
}

// GetChannelSegments returns the full retained segment resource list for a channel.
func (s *Store) GetChannelSegments(channelID string) (*ChannelSegments, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	timeline := s.channelTimeline[channelID]
	ch, hasCh := s.channels[channelID]
	if len(timeline) == 0 && !hasCh {
		return nil, false
	}

	resp := &ChannelSegments{
		ChannelID:       channelID,
		SegmentDuration: 2.0,
		Segments:        make([]SegmentInfo, 0, len(timeline)),
	}
	if hasCh {
		resp.SourceType = ch.SourceType
		resp.Live = ch.Live
		resp.Epoch = ch.StartedAt
		if ch.SegmentDuration > 0 {
			resp.SegmentDuration = ch.SegmentDuration
		}
	}

	for _, item := range timeline {
		resp.Segments = append(resp.Segments, *item)
	}
	resp.TotalSegments = len(resp.Segments)
	if len(resp.Segments) > 0 {
		first := resp.Segments[0]
		last := resp.Segments[len(resp.Segments)-1]
		resp.WindowStartSec = first.MediaStartSec
		resp.WindowEndSec = last.MediaStartSec + last.Duration
	}
	return resp, true
}

// MergeRemoteSegmentList merges segment metadata fetched via P2P from an origin/peer
// so edge nodes that joined mid-broadcast know the full retained timeline for DVR.
func (s *Store) MergeRemoteSegmentList(remote *ChannelSegments) {
	if remote == nil || remote.ChannelID == "" || len(remote.Segments) == 0 {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	existingMap := make(map[string]*SegmentInfo)
	for _, item := range s.channelTimeline[remote.ChannelID] {
		existingMap[item.Filename] = item
	}
	for _, item := range remote.Segments {
		if _, ok := existingMap[item.Filename]; !ok {
			cp := item
			existingMap[item.Filename] = &cp
		}
	}
	merged := make([]*SegmentInfo, 0, len(existingMap))
	for _, item := range existingMap {
		merged = append(merged, item)
	}
	sort.Slice(merged, func(i, j int) bool {
		return merged[i].Seq < merged[j].Seq
	})
	s.channelTimeline[remote.ChannelID] = merged
}

func buildHLSPlaylist(entries []*SegmentInfo) string {
	targetDur := 2
	for _, seg := range entries {
		if int(seg.Duration+0.99) > targetDur {
			targetDur = int(seg.Duration + 0.99)
		}
	}
	firstSeq := entries[0].Seq
	var b strings.Builder
	b.WriteString("#EXTM3U\n")
	b.WriteString("#EXT-X-VERSION:3\n")
	b.WriteString(fmt.Sprintf("#EXT-X-TARGETDURATION:%d\n", targetDur))
	b.WriteString(fmt.Sprintf("#EXT-X-MEDIA-SEQUENCE:%d\n", firstSeq))
	for _, seg := range entries {
		dur := seg.Duration
		if dur <= 0 {
			dur = 2.0
		}
		b.WriteString(fmt.Sprintf("#EXTINF:%.3f,\n%s\n", dur, seg.Filename))
	}
	return b.String()
}

func (s *Store) ClearChannelStream(channelID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.clearChannelSegmentsLocked(channelID)
}

// clearChannelSegmentsLocked drops every cached segment of a channel (RAM + disk + timeline).
// Segment filenames restart at seg_000000.ts for every new broadcast, so keeping the old
// ones would serve stale video for any filename the new stream has not produced yet.
func (s *Store) clearChannelSegmentsLocked(channelID string) {
	s.channelEpochGen[channelID]++
	prefix := channelID + "/"
	for key, elem := range s.lruMap {
		if !strings.HasPrefix(key, prefix) {
			continue
		}
		entry := elem.Value.(*lruEntry)
		s.lruList.Remove(elem)
		delete(s.lruMap, key)
		s.cacheUsed -= int64(len(entry.seg.Data))
	}
	if s.cacheUsed < 0 {
		s.cacheUsed = 0
	}
	for key, elem := range s.diskMap {
		if !strings.HasPrefix(key, prefix) {
			continue
		}
		entry := elem.Value.(*diskEntry)
		s.diskList.Remove(elem)
		delete(s.diskMap, key)
		s.diskUsed -= entry.size
	}
	if s.diskUsed < 0 {
		s.diskUsed = 0
	}
	delete(s.playlists, channelID)
	delete(s.channelTimeline, channelID)
	_ = os.RemoveAll(s.SegmentsDir(channelID))
	_ = os.RemoveAll(s.LiveDir(channelID))
}

func (s *Store) RecordP2PSent(n int64) {
	s.p2pSentBytes.Add(n)
}

func (s *Store) RecordHTTPServed(n int64) {
	s.httpServedBytes.Add(n)
}

func (s *Store) Stats() StatsSnapshot {
	s.mu.RLock()
	cached := s.lruList.Len()
	used := s.cacheUsed
	maxB := s.maxCacheBytes
	diskUsed := s.diskUsed
	diskMax := s.maxDiskBytes
	s.mu.RUnlock()

	return StatsSnapshot{
		OriginBytes:        s.originBytes.Load(),
		P2PReceivedBytes:   s.p2pReceivedBytes.Load(),
		P2PSentBytes:       s.p2pSentBytes.Load(),
		HTTPServedBytes:    s.httpServedBytes.Load(),
		CacheHits:          s.cacheHits.Load(),
		CacheMisses:        s.cacheMisses.Load(),
		CachedSegments:     cached,
		CacheUsedBytes:     used,
		CacheMaxBytes:      maxB,
		DiskCacheUsedBytes: diskUsed,
		DiskCacheMaxBytes:  diskMax,
	}
}

// StartCleanupLoop runs periodic disk garbage collection until ctx is canceled.
func (s *Store) StartCleanupLoop(ctx context.Context, activeVODKeys func() map[string]bool) {
	go func() {
		ticker := time.NewTicker(60 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				var active map[string]bool
				if activeVODKeys != nil {
					active = activeVODKeys()
				}
				s.CleanupDisk(active)
			}
		}
	}()
}

// cleanupOnStartup purges orphaned segment/live/temp files and incomplete or unreferenced VOD caches
// left behind from previous process runs before this node begins serving traffic.
func (s *Store) cleanupOnStartup() {
	var removedEntries int
	var reclaimedBytes int64

	// All live timelines start empty on boot, so anything under segments/ or live/ is stale.
	for _, sub := range []string{"segments", "live"} {
		root := filepath.Join(s.dataDir, sub)
		entries, err := os.ReadDir(root)
		if err != nil {
			continue
		}
		for _, e := range entries {
			p := filepath.Join(root, e.Name())
			sz, _ := pathSizeAndMtime(p)
			if err := os.RemoveAll(p); err == nil {
				removedEntries++
				reclaimedBytes += sz
			}
		}
	}

	// Remove abandoned multipart upload temp files in assets/.
	if entries, err := os.ReadDir(s.AssetsDir()); err == nil {
		for _, e := range entries {
			if e.IsDir() || !isTempArtifact(e.Name()) {
				continue
			}
			p := filepath.Join(s.AssetsDir(), e.Name())
			sz, _ := pathSizeAndMtime(p)
			if err := os.Remove(p); err == nil {
				removedEntries++
				reclaimedBytes += sz
			}
		}
	}

	// Remove orphaned or incomplete vod-cache directories (missing asset or incomplete vod.m3u8).
	s.mu.RLock()
	knownAssets := make(map[string]bool, len(s.assets))
	for id := range s.assets {
		knownAssets[sanitizeID(id)] = true
	}
	s.mu.RUnlock()

	cacheRoot := filepath.Join(s.dataDir, "vod-cache")
	if entries, err := os.ReadDir(cacheRoot); err == nil {
		for _, e := range entries {
			p := filepath.Join(cacheRoot, e.Name())
			assetKey := vodCacheAssetKey(e.Name())
			incomplete := false
			if e.IsDir() {
				pl, err := os.ReadFile(filepath.Join(p, "vod.m3u8"))
				incomplete = err != nil || !strings.Contains(string(pl), "#EXT-X-ENDLIST")
			}
			if assetKey == "" || !knownAssets[assetKey] || incomplete {
				sz, _ := pathSizeAndMtime(p)
				if err := os.RemoveAll(p); err == nil {
					removedEntries++
					reclaimedBytes += sz
				}
			}
		}
	}

	if removedEntries > 0 {
		log.Printf("[store] startup cleanup removed %d stale entries (%.2f MB reclaimed)",
			removedEntries, float64(reclaimedBytes)/(1024*1024))
	}
}

// CleanupDisk reclaims expired live segments, idle/orphaned directories, stale temp files,
// and inactive VOD slice caches exceeding MaxVODCacheBytes.
func (s *Store) CleanupDisk(activeVODKeys map[string]bool) {
	now := time.Now()
	nowMs := now.UnixMilli()

	var pathsToRemove []string
	s.mu.Lock()
	staleCutoffMs := int64((s.liveWindowSec + 60.0) * 1000)

	for chID, timeline := range s.channelTimeline {
		ch, hasCh := s.channels[chID]
		if !hasCh || !ch.Live {
			// Clear idle channels whose newest segment has aged past the retention window.
			if len(timeline) == 0 || nowMs-timeline[len(timeline)-1].CreatedAt > staleCutoffMs {
				s.clearChannelSegmentsLocked(chID)
			}
			continue
		}
		if ch.SourceType == SourceVODLive {
			continue
		}
		// Evict aged-out segments from active live channels even if push stalled.
		segDir := s.SegmentsDir(chID)
		for len(timeline) > 15 && timeline[0].CreatedAt > 0 && nowMs-timeline[0].CreatedAt > staleCutoffMs {
			evicted := timeline[0]
			timeline = timeline[1:]
			evKey := segmentKey(chID, evicted.Filename)
			if elem, ok := s.lruMap[evKey]; ok {
				entry := elem.Value.(*lruEntry)
				s.lruList.Remove(elem)
				delete(s.lruMap, evKey)
				s.cacheUsed -= int64(len(entry.seg.Data))
			}
			if p, ok := s.removeDiskLRULocked(evKey); ok {
				pathsToRemove = append(pathsToRemove, p)
			} else {
				pathsToRemove = append(pathsToRemove, filepath.Join(segDir, filepath.Base(evicted.Filename)))
			}
		}
		s.channelTimeline[chID] = timeline
	}

	knownAssets := make(map[string]bool, len(s.assets))
	for id := range s.assets {
		knownAssets[sanitizeID(id)] = true
	}
	liveChannels := make(map[string]bool, len(s.channels))
	for id, ch := range s.channels {
		if ch.Live {
			liveChannels[sanitizeID(id)] = true
		}
	}
	trackedSegChannels := make(map[string]bool, len(s.channelTimeline))
	for id, tl := range s.channelTimeline {
		if len(tl) > 0 {
			trackedSegChannels[sanitizeID(id)] = true
		}
	}
	maxVODBytes := s.maxVODCacheBytes
	s.mu.Unlock()

	for _, p := range pathsToRemove {
		_ = os.Remove(p)
	}

	// Sweep orphaned directories & stale .tmp files under segments/.
	segRoot := filepath.Join(s.dataDir, "segments")
	if entries, err := os.ReadDir(segRoot); err == nil {
		for _, e := range entries {
			p := filepath.Join(segRoot, e.Name())
			if !liveChannels[e.Name()] && !trackedSegChannels[e.Name()] {
				if _, mtime := pathSizeAndMtime(p); now.Sub(mtime) > 60*time.Second {
					_ = os.RemoveAll(p)
				}
				continue
			}
			if e.IsDir() {
				if files, err := os.ReadDir(p); err == nil {
					for _, f := range files {
						if !f.IsDir() && isTempArtifact(f.Name()) {
							if info, err := f.Info(); err == nil && now.Sub(info.ModTime()) > 5*time.Minute {
								_ = os.Remove(filepath.Join(p, f.Name()))
							}
						}
					}
				}
			}
		}
	}

	// Sweep leftover FFmpeg workdirs for non-live channels under live/.
	liveRoot := filepath.Join(s.dataDir, "live")
	if entries, err := os.ReadDir(liveRoot); err == nil {
		for _, e := range entries {
			if liveChannels[e.Name()] {
				continue
			}
			p := filepath.Join(liveRoot, e.Name())
			if _, mtime := pathSizeAndMtime(p); now.Sub(mtime) > 60*time.Second {
				_ = os.RemoveAll(p)
			}
		}
	}

	// Sweep abandoned upload temp files under assets/.
	if entries, err := os.ReadDir(s.AssetsDir()); err == nil {
		for _, e := range entries {
			if e.IsDir() || !isTempArtifact(e.Name()) {
				continue
			}
			if info, err := e.Info(); err == nil && now.Sub(info.ModTime()) > 10*time.Minute {
				_ = os.Remove(filepath.Join(s.AssetsDir(), e.Name()))
			}
		}
	}

	// Sweep orphaned vod-cache entries and enforce maxVODCacheBytes across inactive caches.
	type vodCacheItem struct {
		path  string
		size  int64
		mtime time.Time
	}
	cacheRoot := filepath.Join(s.dataDir, "vod-cache")
	if entries, err := os.ReadDir(cacheRoot); err == nil {
		var totalBytes int64
		var inactive []vodCacheItem
		for _, e := range entries {
			name := e.Name()
			p := filepath.Join(cacheRoot, name)
			sz, mtime := pathSizeAndMtime(p)
			if activeVODKeys[name] {
				totalBytes += sz
				continue
			}
			assetKey := vodCacheAssetKey(name)
			if assetKey == "" || !knownAssets[assetKey] {
				if now.Sub(mtime) > 60*time.Second {
					_ = os.RemoveAll(p)
				}
				continue
			}
			totalBytes += sz
			inactive = append(inactive, vodCacheItem{path: p, size: sz, mtime: mtime})
		}

		if totalBytes > maxVODBytes && len(inactive) > 0 {
			sort.Slice(inactive, func(i, j int) bool {
				return inactive[i].mtime.Before(inactive[j].mtime)
			})
			for _, item := range inactive {
				if totalBytes <= maxVODBytes {
					break
				}
				if now.Sub(item.mtime) <= 60*time.Second {
					continue
				}
				if err := os.RemoveAll(item.path); err == nil {
					totalBytes -= item.size
					log.Printf("[store] evicted idle vod-cache %s (%.2f MB)", filepath.Base(item.path), float64(item.size)/(1024*1024))
				}
			}
		}
	}
}

func isTempArtifact(name string) bool {
	return strings.HasSuffix(name, ".tmp") || strings.Contains(name, ".tmp.")
}

func vodCacheAssetKey(dirName string) string {
	idx := strings.LastIndex(dirName, "-")
	if idx <= 0 {
		return ""
	}
	return dirName[:idx]
}

func pathSizeAndMtime(root string) (int64, time.Time) {
	info, err := os.Stat(root)
	if err != nil {
		return 0, time.Time{}
	}
	latest := info.ModTime()
	if !info.IsDir() {
		return info.Size(), latest
	}
	var total int64
	_ = filepath.WalkDir(root, func(_ string, d os.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		fi, err := d.Info()
		if err != nil {
			return nil
		}
		if fi.ModTime().After(latest) {
			latest = fi.ModTime()
		}
		if !fi.IsDir() {
			total += fi.Size()
		}
		return nil
	})
	return total, latest
}

func (s *Store) metaPath() string {
	return filepath.Join(s.dataDir, "meta.json")
}

func (s *Store) loadMeta() {
	raw, err := os.ReadFile(s.metaPath())
	if err != nil {
		return
	}
	var meta persistedMeta
	if err := json.Unmarshal(raw, &meta); err != nil {
		return
	}
	for id, ch := range meta.Channels {
		// On restart, local ingest processes are not yet running
		if ch.OriginNodeID == s.nodeID {
			ch.Live = false
			ch.SourceType = SourceIdle
		}
		s.channels[id] = ch
	}
	for id, a := range meta.Assets {
		a.Path = filepath.Join(s.AssetsDir(), a.Filename)
		if _, err := os.Stat(a.Path); err == nil {
			s.assets[id] = a
		}
	}
	for id, sc := range meta.Schedules {
		s.schedules[id] = sc
	}
	for chID := range s.channels {
		s.refreshChannelNextScheduleLocked(chID)
	}
}

func (s *Store) saveMetaLocked() error {
	meta := persistedMeta{
		Channels:  s.channels,
		Assets:    s.assets,
		Schedules: s.schedules,
	}
	raw, err := json.MarshalIndent(meta, "", "  ")
	if err != nil {
		return err
	}
	tmp := s.metaPath() + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, s.metaPath())
}

func sanitizeID(id string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(strings.TrimSpace(id)) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		}
	}
	if b.Len() == 0 {
		return "ch-" + randomHex(4)
	}
	return b.String()
}

func inferSegmentContentType(filename string) string {
	lower := strings.ToLower(filename)
	switch {
	case strings.HasSuffix(lower, ".ts"):
		return "video/mp2t"
	case strings.HasSuffix(lower, ".m4s"):
		return "video/iso.segment"
	case strings.HasSuffix(lower, ".mp4"):
		return "video/mp4"
	default:
		return "application/octet-stream"
	}
}

func randomHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}
