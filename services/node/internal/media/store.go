package media

import (
	"container/list"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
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

type Channel struct {
	ID              string     `json:"id"`
	Name            string     `json:"name"`
	Description     string     `json:"description"`
	SourceType      SourceType `json:"sourceType"`
	Live            bool       `json:"live"`
	OriginNodeID    string     `json:"originNodeId"`
	CurrentAssetID  string     `json:"currentAssetId,omitempty"`
	StreamKey       string     `json:"streamKey,omitempty"`
	StartedAt       int64      `json:"startedAt,omitempty"`
	UpdatedAt       int64      `json:"updatedAt"`
	LatestSeq       int64      `json:"latestSeq"`
	SegmentDuration float64    `json:"segmentDuration"`
}

// PublicChannel hides the sensitive StreamKey for viewer-facing endpoints.
type PublicChannel struct {
	ID              string     `json:"id"`
	Name            string     `json:"name"`
	Description     string     `json:"description"`
	SourceType      SourceType `json:"sourceType"`
	Live            bool       `json:"live"`
	OriginNodeID    string     `json:"originNodeId"`
	CurrentAssetID  string     `json:"currentAssetId,omitempty"`
	StartedAt       int64      `json:"startedAt,omitempty"`
	UpdatedAt       int64      `json:"updatedAt"`
	LatestSeq       int64      `json:"latestSeq"`
	SegmentDuration float64    `json:"segmentDuration"`
}

func (c *Channel) Public() PublicChannel {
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
	ContentType   string
	Data          []byte
	CreatedAt     int64
	OriginNodeID  string
	FetchedViaP2P bool
}

type SegmentMeta struct {
	ChannelID    string  `json:"channelId"`
	Filename     string  `json:"filename"`
	Seq          int64   `json:"seq"`
	Duration     float64 `json:"duration"`
	Size         int     `json:"size"`
	OriginNodeID string  `json:"originNodeId"`
	Playlist     string  `json:"playlist,omitempty"`
}

type StatsSnapshot struct {
	OriginBytes      int64 `json:"originBytes"`
	P2PReceivedBytes int64 `json:"p2pReceivedBytes"`
	P2PSentBytes     int64 `json:"p2pSentBytes"`
	HTTPServedBytes  int64 `json:"httpServedBytes"`
	CacheHits        int64 `json:"cacheHits"`
	CacheMisses      int64 `json:"cacheMisses"`
	CachedSegments   int   `json:"cachedSegments"`
	CacheUsedBytes   int64 `json:"cacheUsedBytes"`
	CacheMaxBytes    int64 `json:"cacheMaxBytes"`
}

type lruEntry struct {
	key string
	seg *Segment
}

type playlistRecord struct {
	content   string
	updatedAt int64
}

type persistedMeta struct {
	Channels map[string]*Channel `json:"channels"`
	Assets   map[string]*Asset   `json:"assets"`
}

type Store struct {
	mu            sync.RWMutex
	nodeID        string
	role          string // origin | edge | hybrid — edge nodes never own channels
	dataDir       string
	maxCacheBytes int64
	cacheUsed     int64

	channels     map[string]*Channel
	assets       map[string]*Asset
	playlists    map[string]*playlistRecord
	channelOrder map[string][]*Segment // sliding window for synthetic m3u8

	lruList *list.List
	lruMap  map[string]*list.Element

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

	maxBytes := int64(maxCacheMB) * 1024 * 1024
	if maxBytes <= 0 {
		maxBytes = 256 * 1024 * 1024
	}

	s := &Store{
		nodeID:        nodeID,
		role:          role,
		dataDir:       dataDir,
		maxCacheBytes: maxBytes,
		channels:      make(map[string]*Channel),
		assets:        make(map[string]*Asset),
		playlists:     make(map[string]*playlistRecord),
		channelOrder:  make(map[string][]*Segment),
		lruList:       list.New(),
		lruMap:        make(map[string]*list.Element),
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

	return s, nil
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
	_ = s.saveMetaLocked()
	return &copied
}

// MergeRemoteChannel updates local view of a channel learned via backend P2P gossip.
func (s *Store) MergeRemoteChannel(ch *Channel) bool {
	if ch == nil || ch.ID == "" {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	existing, ok := s.channels[ch.ID]
	if ok {
		// Never let an idle copy mask a channel that is live on its origin.
		if existing.Live && !ch.Live {
			return false
		}
		if existing.UpdatedAt >= ch.UpdatedAt && ch.Live == existing.Live {
			return false
		}
	}
	copied := *ch
	// The origin restarted its broadcast (fresh StartedAt): cached segments are
	// from the previous run and their filenames will be reused, so drop them.
	if ok && ch.Live && existing.StartedAt != ch.StartedAt {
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
	delete(s.channels, id)
	delete(s.playlists, id)
	delete(s.channelOrder, id)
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

func segmentKey(channelID, filename string) string {
	return channelID + "/" + filename
}

func (s *Store) PutSegment(seg *Segment) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if seg.CreatedAt == 0 {
		seg.CreatedAt = time.Now().UnixMilli()
	}
	if seg.ContentType == "" {
		seg.ContentType = inferSegmentContentType(seg.Filename)
	}

	key := segmentKey(seg.ChannelID, seg.Filename)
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

	// Track rolling window of segments per channel (last 10 segments) for synthetic playlist fallback
	window := s.channelOrder[seg.ChannelID]
	replaced := false
	for i, existing := range window {
		if existing.Filename == seg.Filename {
			window[i] = seg
			replaced = true
			break
		}
	}
	if !replaced {
		window = append(window, seg)
		if len(window) > 10 {
			window = window[len(window)-10:]
		}
	}
	s.channelOrder[seg.ChannelID] = window

	if ch, ok := s.channels[seg.ChannelID]; ok {
		if seg.Seq > ch.LatestSeq {
			ch.LatestSeq = seg.Seq
		}
		ch.UpdatedAt = time.Now().UnixMilli()
	}

	if seg.FetchedViaP2P {
		s.p2pReceivedBytes.Add(size)
	} else {
		s.originBytes.Add(size)
	}
}

func (s *Store) GetSegment(channelID, filename string) (*Segment, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	key := segmentKey(channelID, filename)
	elem, ok := s.lruMap[key]
	if !ok {
		s.cacheMisses.Add(1)
		return nil, false
	}
	s.lruList.MoveToFront(elem)
	s.cacheHits.Add(1)
	return elem.Value.(*lruEntry).seg, true
}

func (s *Store) HasSegment(channelID, filename string) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	_, ok := s.lruMap[segmentKey(channelID, filename)]
	return ok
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

	// Synthesize a standard live HLS playlist from rolling segment window if available
	window := s.channelOrder[channelID]
	if len(window) == 0 {
		return "", false
	}

	targetDur := 2
	for _, seg := range window {
		if int(seg.Duration+0.99) > targetDur {
			targetDur = int(seg.Duration + 0.99)
		}
	}
	firstSeq := window[0].Seq
	var b strings.Builder
	b.WriteString("#EXTM3U\n")
	b.WriteString("#EXT-X-VERSION:3\n")
	b.WriteString(fmt.Sprintf("#EXT-X-TARGETDURATION:%d\n", targetDur))
	b.WriteString(fmt.Sprintf("#EXT-X-MEDIA-SEQUENCE:%d\n", firstSeq))
	for _, seg := range window {
		dur := seg.Duration
		if dur <= 0 {
			dur = 2.0
		}
		b.WriteString(fmt.Sprintf("#EXTINF:%.3f,\n%s\n", dur, seg.Filename))
	}
	return b.String(), true
}

func (s *Store) ClearChannelStream(channelID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.clearChannelSegmentsLocked(channelID)
}

// clearChannelSegmentsLocked drops every cached segment of a channel. Segment
// filenames restart at seg_000000.ts for every new broadcast, so keeping the old
// ones would serve stale video for any filename the new stream has not produced yet.
func (s *Store) clearChannelSegmentsLocked(channelID string) {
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
	delete(s.playlists, channelID)
	delete(s.channelOrder, channelID)
	if ch, ok := s.channels[channelID]; ok {
		ch.LatestSeq = 0
	}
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
	s.mu.RUnlock()

	return StatsSnapshot{
		OriginBytes:      s.originBytes.Load(),
		P2PReceivedBytes: s.p2pReceivedBytes.Load(),
		P2PSentBytes:     s.p2pSentBytes.Load(),
		HTTPServedBytes:  s.httpServedBytes.Load(),
		CacheHits:        s.cacheHits.Load(),
		CacheMisses:      s.cacheMisses.Load(),
		CachedSegments:   cached,
		CacheUsedBytes:   used,
		CacheMaxBytes:    maxB,
	}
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
			// Edge nodes cannot own channels: a self-claimed record is a stale
			// placeholder (old default room) that would mask the real origin's state.
			if s.role == "edge" {
				continue
			}
		}
		s.channels[id] = ch
	}
	for id, a := range meta.Assets {
		a.Path = filepath.Join(s.AssetsDir(), a.Filename)
		if _, err := os.Stat(a.Path); err == nil {
			s.assets[id] = a
		}
	}
}

func (s *Store) saveMetaLocked() error {
	meta := persistedMeta{
		Channels: s.channels,
		Assets:   s.assets,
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
