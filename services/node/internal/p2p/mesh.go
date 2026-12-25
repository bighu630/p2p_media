package p2p

import (
	"bytes"
	"context"
	"crypto/rand"
	mathrand "math/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/p2p-media/node/internal/config"
	"github.com/p2p-media/node/internal/media"
)

const (
	GossipSegmentAnnounce = "segment_announce"
	GossipChannelUpdate   = "channel_update"
	defaultMaxHops        = 6
	defaultFanout         = 4
	peerExpireAfter       = 60 * time.Second
)

type PeerInfo struct {
	NodeID    string   `json:"nodeId"`
	P2PURL    string   `json:"p2pUrl"`
	PublicURL string   `json:"publicUrl"`
	Role      string   `json:"role"`
	Region    string   `json:"region"`
	LastSeen  int64    `json:"lastSeen"`
	LatencyMs int64    `json:"latencyMs"`
	Channels  []string `json:"channels,omitempty"`
}

type HandshakeRequest struct {
	Self     PeerInfo          `json:"self"`
	Peers    []PeerInfo        `json:"peers"`
	Channels []*media.Channel  `json:"channels,omitempty"`
}

type HandshakeResponse struct {
	Self     PeerInfo          `json:"self"`
	Peers    []PeerInfo        `json:"peers"`
	Channels []*media.Channel  `json:"channels,omitempty"`
}

type GossipMessage struct {
	MsgID        string             `json:"msgId"`
	Type         string             `json:"type"`
	SenderID     string             `json:"senderId"`
	SenderP2PURL string             `json:"senderP2pUrl"`
	Hops         int                `json:"hops"`
	MaxHops      int                `json:"maxHops"`
	Timestamp    int64              `json:"timestamp"`
	Channel      *media.Channel     `json:"channel,omitempty"`
	Segment      *media.SegmentMeta `json:"segment,omitempty"`
}

type inflightCall struct {
	done chan struct{}
	seg  *media.Segment
	err  error
}

type Mesh struct {
	cfg    *config.Config
	store  *media.Store
	client *http.Client

	mu              sync.RWMutex
	peers           map[string]*PeerInfo        // keyed by nodeId
	holders         map[string]map[string]int64 // segKey -> nodeId -> lastAnnouncedMs
	seenMsgs        map[string]int64            // msgId -> seenAtMs
	segListSyncedAt map[string]int64            // channelID -> last full P2P sync ms

	inflightMu sync.Mutex
	inflight   map[string]*inflightCall

	// OnRemoteTakeover is called when gossip says another node now owns a channel
	// (OriginNodeID changed), so a local ingest job for it must stop.
	OnRemoteTakeover func(channelID string)
}

func NewMesh(cfg *config.Config, store *media.Store) *Mesh {
	return &Mesh{
		cfg:   cfg,
		store: store,
		client: &http.Client{
			Timeout: 20 * time.Second,
			Transport: &http.Transport{
				MaxIdleConns:        128,
				MaxIdleConnsPerHost: 16,
				IdleConnTimeout:     60 * time.Second,
			},
		},
		peers:    make(map[string]*PeerInfo),
		holders:  make(map[string]map[string]int64),
		seenMsgs:        make(map[string]int64),
		segListSyncedAt: make(map[string]int64),
		inflight:        make(map[string]*inflightCall),
	}
}

func (m *Mesh) SelfInfo() PeerInfo {
	chs := m.store.ListChannels()
	chIDs := make([]string, 0, len(chs))
	for _, ch := range chs {
		if ch.Live {
			chIDs = append(chIDs, ch.ID)
		}
	}
	return PeerInfo{
		NodeID:    m.cfg.NodeID,
		P2PURL:    m.cfg.P2PURL,
		PublicURL: m.cfg.PublicURL,
		Role:      m.cfg.Role,
		Region:    m.cfg.Region,
		LastSeen:  time.Now().UnixMilli(),
		Channels:  chIDs,
	}
}

func (m *Mesh) Start(ctx context.Context) {
	// Immediate bootstrap dial
	go m.dialBootstrapPeers(ctx)

	ticker := time.NewTicker(15 * time.Second)
	cleanupTicker := time.NewTicker(30 * time.Second)
	go func() {
		defer ticker.Stop()
		defer cleanupTicker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				m.syncPeers(ctx)
			case <-cleanupTicker.C:
				m.pruneStaleState()
			}
		}
	}()
}

func (m *Mesh) dialBootstrapPeers(ctx context.Context) {
	for _, peerURL := range m.cfg.BootstrapPeers {
		if peerURL == "" || peerURL == m.cfg.P2PURL {
			continue
		}
		go func(u string) {
			backoff := []time.Duration{0, 500 * time.Millisecond, 1500 * time.Millisecond}
			for _, wait := range backoff {
				if wait > 0 {
					select {
					case <-ctx.Done():
						return
					case <-time.After(wait):
					}
				}
				if err := m.DialPeer(ctx, u); err == nil {
					log.Printf("[p2p] connected to bootstrap peer %s", u)
					return
				}
			}
			log.Printf("[p2p] bootstrap dial %s failed after retries; will retry on next sync", u)
		}(peerURL)
	}
}

func (m *Mesh) syncPeers(ctx context.Context) {
	// Re-dial bootstrap peers if we have no active peers
	peers := m.ListPeers()
	if len(peers) == 0 && len(m.cfg.BootstrapPeers) > 0 {
		m.dialBootstrapPeers(ctx)
		return
	}
	for _, p := range peers {
		go func(target string) {
			if err := m.DialPeer(ctx, target); err != nil {
				log.Printf("[p2p] heartbeat to %s failed: %v", target, err)
			}
		}(p.P2PURL)
	}
}

func (m *Mesh) DialPeer(ctx context.Context, peerURL string) error {
	peerURL = strings.TrimRight(strings.TrimSpace(peerURL), "/")
	if peerURL == "" || peerURL == m.cfg.P2PURL {
		return nil
	}

	reqBody := HandshakeRequest{
		Self:     m.SelfInfo(),
		Peers:    m.ListPeers(),
		Channels: m.store.ListChannels(),
	}
	raw, err := json.Marshal(reqBody)
	if err != nil {
		return err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, peerURL+"/p2p/handshake", bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if m.cfg.P2PSecret != "" {
		req.Header.Set("X-P2P-Secret", m.cfg.P2PSecret)
	}

	start := time.Now()
	resp, err := m.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return fmt.Errorf("handshake status %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}

	latencyMs := time.Since(start).Milliseconds()
	var hs HandshakeResponse
	if err := json.NewDecoder(resp.Body).Decode(&hs); err != nil {
		return err
	}

	hs.Self.LatencyMs = latencyMs
	hs.Self.LastSeen = time.Now().UnixMilli()
	m.UpsertPeer(hs.Self)

	for _, ch := range hs.Channels {
		m.store.MergeRemoteChannel(ch)
		m.notifyTakeover(ch)
	}

	// Transitive peer discovery: dial newly discovered peers
	for _, discovered := range hs.Peers {
		if discovered.NodeID == "" || discovered.NodeID == m.cfg.NodeID || discovered.P2PURL == m.cfg.P2PURL {
			continue
		}
		if !m.HasPeer(discovered.NodeID) {
			m.UpsertPeer(discovered)
			go func(u string) {
				_ = m.DialPeer(context.Background(), u)
			}(discovered.P2PURL)
		}
	}

	return nil
}

func (m *Mesh) HandleHandshake(req HandshakeRequest) HandshakeResponse {
	if req.Self.NodeID != "" && req.Self.NodeID != m.cfg.NodeID {
		req.Self.LastSeen = time.Now().UnixMilli()
		m.UpsertPeer(req.Self)
	}
	for _, ch := range req.Channels {
		m.store.MergeRemoteChannel(ch)
		m.notifyTakeover(ch)
	}
	for _, p := range req.Peers {
		if p.NodeID != "" && p.NodeID != m.cfg.NodeID && p.P2PURL != m.cfg.P2PURL && !m.HasPeer(p.NodeID) {
			m.UpsertPeer(p)
		}
	}
	return HandshakeResponse{
		Self:     m.SelfInfo(),
		Peers:    m.ListPeers(),
		Channels: m.store.ListChannels(),
	}
}

func (m *Mesh) UpsertPeer(p PeerInfo) {
	if p.NodeID == "" || p.NodeID == m.cfg.NodeID || p.P2PURL == "" {
		return
	}
	p.P2PURL = strings.TrimRight(p.P2PURL, "/")
	if p.PublicURL == "" {
		p.PublicURL = p.P2PURL
	}
	if p.LastSeen == 0 {
		p.LastSeen = time.Now().UnixMilli()
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	if existing, ok := m.peers[p.NodeID]; ok {
		if p.LatencyMs == 0 {
			p.LatencyMs = existing.LatencyMs
		}
	}
	cp := p
	m.peers[p.NodeID] = &cp
}

func (m *Mesh) hasOtherPeers(excludeNodeID string) bool {
	for _, p := range m.ListPeers() {
		if p.NodeID != excludeNodeID && p.NodeID != m.cfg.NodeID {
			return true
		}
	}
	return false
}

func (m *Mesh) HasPeer(nodeID string) bool {
	m.mu.RLock()
	defer m.mu.RUnlock()
	_, ok := m.peers[nodeID]
	return ok
}

func (m *Mesh) ListPeers() []PeerInfo {
	m.mu.RLock()
	defer m.mu.RUnlock()
	now := time.Now().UnixMilli()
	out := make([]PeerInfo, 0, len(m.peers))
	for _, p := range m.peers {
		if now-p.LastSeen <= peerExpireAfter.Milliseconds() {
			out = append(out, *p)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].LatencyMs != out[j].LatencyMs {
			return out[i].LatencyMs < out[j].LatencyMs
		}
		return out[i].NodeID < out[j].NodeID
	})
	return out
}

func (m *Mesh) AnnounceChannel(ch *media.Channel) {
	if ch == nil {
		return
	}
	pubCopy := *ch
	pubCopy.StreamKey = "" // never gossip sensitive stream key
	msg := GossipMessage{
		MsgID:        randomID(),
		Type:         GossipChannelUpdate,
		SenderID:     m.cfg.NodeID,
		SenderP2PURL: m.cfg.P2PURL,
		Hops:         0,
		MaxHops:      defaultMaxHops,
		Timestamp:    time.Now().UnixMilli(),
		Channel:      &pubCopy,
	}
	m.markSeen(msg.MsgID)
	go m.broadcastGossip(msg, "")
}

func (m *Mesh) AnnounceSegment(ch *media.Channel, seg *media.Segment, playlist string) {
	if seg == nil {
		return
	}
	m.AnnounceSegmentMeta(ch, seg, len(seg.Data), playlist)
}

func (m *Mesh) AnnounceSegmentMeta(ch *media.Channel, seg *media.Segment, size int, playlist string) {
	if seg == nil {
		return
	}
	var chCopy *media.Channel
	if ch != nil {
		c := *ch
		c.StreamKey = ""
		chCopy = &c
	}
	msg := GossipMessage{
		MsgID:        randomID(),
		Type:         GossipSegmentAnnounce,
		SenderID:     m.cfg.NodeID,
		SenderP2PURL: m.cfg.P2PURL,
		Hops:         0,
		MaxHops:      defaultMaxHops,
		Timestamp:    time.Now().UnixMilli(),
		Channel:      chCopy,
		Segment: &media.SegmentMeta{
			ChannelID:     seg.ChannelID,
			Filename:      seg.Filename,
			Seq:           seg.Seq,
			Duration:      seg.Duration,
			MediaStartSec: seg.MediaStartSec,
			Size:          size,
			OriginNodeID:  seg.OriginNodeID,
			Playlist:      playlist,
		},
	}
	m.markSeen(msg.MsgID)
	go m.broadcastGossip(msg, "")
}

// notifyTakeover tells the ingest manager that another node now owns this channel
// (its OriginNodeID changed), so a local ingest job must stop instead of fighting
// over the same channel.
func (m *Mesh) notifyTakeover(ch *media.Channel) {
	if ch == nil || !ch.Live || ch.OriginNodeID == "" || ch.OriginNodeID == m.cfg.NodeID {
		return
	}
	if m.OnRemoteTakeover != nil {
		m.OnRemoteTakeover(ch.ID)
	}
}

func (m *Mesh) HandleGossip(msg GossipMessage) {
	if msg.MsgID == "" || msg.SenderID == m.cfg.NodeID {
		return
	}
	if !m.markSeen(msg.MsgID) {
		return // already seen
	}

	if msg.SenderID != "" && msg.SenderP2PURL != "" {
		m.UpsertPeer(PeerInfo{
			NodeID:   msg.SenderID,
			P2PURL:   msg.SenderP2PURL,
			LastSeen: time.Now().UnixMilli(),
		})
	}

	if msg.Channel != nil {
		m.store.MergeRemoteChannel(msg.Channel)
		m.notifyTakeover(msg.Channel)
	}

	if msg.Type == GossipSegmentAnnounce && msg.Segment != nil {
		segKey := msg.Segment.ChannelID + "/" + msg.Segment.Filename
		m.recordHolder(segKey, msg.SenderID)
		if msg.Segment.OriginNodeID != "" && msg.Segment.OriginNodeID != m.cfg.NodeID {
			m.recordHolder(segKey, msg.Segment.OriginNodeID)
		}
		if msg.Segment.Playlist != "" {
			m.store.PutPlaylist(msg.Segment.ChannelID, msg.Segment.Playlist)
		}

		shouldPrefetch := m.cfg.PrefetchSegments &&
			(!m.cfg.DemandPrefetch || m.store.HasActiveViewers(msg.Segment.ChannelID, 60*time.Second))
		if shouldPrefetch && !m.store.HasSegment(msg.Segment.ChannelID, msg.Segment.Filename) {
			senderID := msg.SenderID
			go func(meta media.SegmentMeta, ch *media.Channel) {
				ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
				defer cancel()
				seg, err := m.FetchSegmentP2P(ctx, meta.ChannelID, meta.Filename, meta.Seq, meta.Duration, meta.MediaStartSec)
				if err != nil {
					log.Printf("[p2p] prefetch %s/%s failed: %v", meta.ChannelID, meta.Filename, err)
					return
				}
				// Only re-announce ourselves if there are downstream peers besides the sender
				if m.hasOtherPeers(senderID) {
					m.AnnounceSegment(ch, seg, "")
				}
			}(*msg.Segment, msg.Channel)
		}
	}

	if msg.Hops+1 < msg.MaxHops {
		forward := msg
		forward.Hops = msg.Hops + 1
		go m.broadcastGossip(forward, msg.SenderID)
	}
}

func (m *Mesh) broadcastGossip(msg GossipMessage, excludePeerID string) {
	peers := m.ListPeers()
	if len(peers) == 0 {
		return
	}

	raw, err := json.Marshal(msg)
	if err != nil {
		return
	}

	// Shuffle peers before applying fanout cap so gossip spreads across the whole mesh
	// instead of repeatedly fanning out only to the 4 lowest-latency peers.
	shuffled := make([]PeerInfo, len(peers))
	copy(shuffled, peers)
	mathrand.Shuffle(len(shuffled), func(i, j int) {
		shuffled[i], shuffled[j] = shuffled[j], shuffled[i]
	})

	sent := 0
	for _, p := range shuffled {
		if p.NodeID == excludePeerID || p.NodeID == m.cfg.NodeID {
			continue
		}
		if sent >= defaultFanout {
			break
		}
		sent++
		go func(target PeerInfo) {
			ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
			defer cancel()
			req, err := http.NewRequestWithContext(ctx, http.MethodPost, target.P2PURL+"/p2p/gossip", bytes.NewReader(raw))
			if err != nil {
				return
			}
			req.Header.Set("Content-Type", "application/json")
			if m.cfg.P2PSecret != "" {
				req.Header.Set("X-P2P-Secret", m.cfg.P2PSecret)
			}
			resp, err := m.client.Do(req)
			if err != nil {
				return
			}
			_, _ = io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
		}(p)
	}
}

// FetchSegmentP2P fetches a missing HLS segment from backend P2P peers with singleflight deduplication.
func (m *Mesh) FetchSegmentP2P(ctx context.Context, channelID, filename string, seq int64, duration, mediaStartSec float64) (*media.Segment, error) {
	if seg, ok := m.store.GetSegment(channelID, filename); ok {
		return seg, nil
	}

	key := channelID + "/" + filename

	m.inflightMu.Lock()
	if call, ok := m.inflight[key]; ok {
		m.inflightMu.Unlock()
		select {
		case <-call.done:
			return call.seg, call.err
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	call := &inflightCall{done: make(chan struct{})}
	m.inflight[key] = call
	m.inflightMu.Unlock()

	defer func() {
		m.inflightMu.Lock()
		delete(m.inflight, key)
		m.inflightMu.Unlock()
		close(call.done)
	}()

	candidates := m.orderedCandidatesFor(key)
	if len(candidates) == 0 {
		call.err = errors.New("no p2p backend peers available")
		return nil, call.err
	}

	var lastErr error
	for _, peer := range candidates {
		url := fmt.Sprintf("%s/p2p/segments/%s/%s", peer.P2PURL, channelID, filename)
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
		if err != nil {
			lastErr = err
			continue
		}
		if m.cfg.P2PSecret != "" {
			req.Header.Set("X-P2P-Secret", m.cfg.P2PSecret)
		}

		resp, err := m.client.Do(req)
		if err != nil {
			lastErr = err
			continue
		}
		if resp.StatusCode != http.StatusOK {
			_, _ = io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
			lastErr = fmt.Errorf("peer %s returned %d", peer.NodeID, resp.StatusCode)
			continue
		}

		data, err := io.ReadAll(io.LimitReader(resp.Body, 32*1024*1024))
		resp.Body.Close()
		if err != nil {
			lastErr = err
			continue
		}

		seg := &media.Segment{
			ChannelID:     channelID,
			Filename:      filename,
			Seq:           seq,
			Duration:      duration,
			MediaStartSec: mediaStartSec,
			ContentType:   resp.Header.Get("Content-Type"),
			Data:          data,
			CreatedAt:     time.Now().UnixMilli(),
			OriginNodeID:  peer.NodeID,
			FetchedViaP2P: true,
		}
		m.store.PutSegment(seg)
		call.seg = seg
		return seg, nil
	}

	if lastErr == nil {
		lastErr = errors.New("segment not found on any backend peer")
	}
	call.err = lastErr
	return nil, lastErr
}

// FetchPlaylistP2P fetches an HLS playlist from backend P2P peers if not cached locally.
func (m *Mesh) FetchPlaylistP2P(ctx context.Context, channelID string) (string, error) {
	peers := m.ListPeers()
	if len(peers) == 0 {
		return "", errors.New("no p2p peers available")
	}
	for _, peer := range peers {
		url := fmt.Sprintf("%s/p2p/playlist/%s", peer.P2PURL, channelID)
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
		if err != nil {
			continue
		}
		if m.cfg.P2PSecret != "" {
			req.Header.Set("X-P2P-Secret", m.cfg.P2PSecret)
		}
		resp, err := m.client.Do(req)
		if err != nil {
			continue
		}
		if resp.StatusCode != http.StatusOK {
			_, _ = io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
			continue
		}
		raw, err := io.ReadAll(io.LimitReader(resp.Body, 1024*1024))
		resp.Body.Close()
		if err == nil && len(raw) > 0 {
			content := string(raw)
			m.store.PutPlaylist(channelID, content)
			return content, nil
		}
	}
	return "", errors.New("playlist not found on peers")
}

// EnsureSegmentListSynced syncs the retained segment timeline from peers at most once
// per cooldown window (30s) when the local store already has segments, avoiding repeated
// WAN transfers and lock contention on every 2s HLS playlist refresh.
func (m *Mesh) EnsureSegmentListSynced(ctx context.Context, channelID string) {
	now := time.Now().UnixMilli()
	m.mu.RLock()
	last := m.segListSyncedAt[channelID]
	m.mu.RUnlock()

	if list, ok := m.store.GetChannelSegments(channelID); ok && list.TotalSegments > 0 && now-last < 30_000 {
		return
	}
	if _, err := m.FetchSegmentListP2P(ctx, channelID); err == nil {
		m.mu.Lock()
		m.segListSyncedAt[channelID] = time.Now().UnixMilli()
		m.mu.Unlock()
	}
}

// FetchSegmentListP2P fetches the authoritative retained segment list from backend peers
// and merges it into the local store so edge nodes can serve full DVR / from-start playback.
func (m *Mesh) FetchSegmentListP2P(ctx context.Context, channelID string) (*media.ChannelSegments, error) {
	peers := m.ListPeers()
	if len(peers) == 0 {
		return nil, errors.New("no p2p peers available")
	}
	var best *media.ChannelSegments
	for _, peer := range peers {
		url := fmt.Sprintf("%s/p2p/segments-list/%s", peer.P2PURL, channelID)
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
		if err != nil {
			continue
		}
		if m.cfg.P2PSecret != "" {
			req.Header.Set("X-P2P-Secret", m.cfg.P2PSecret)
		}
		resp, err := m.client.Do(req)
		if err != nil {
			continue
		}
		if resp.StatusCode != http.StatusOK {
			_, _ = io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
			continue
		}
		var list media.ChannelSegments
		err = json.NewDecoder(io.LimitReader(resp.Body, 8*1024*1024)).Decode(&list)
		resp.Body.Close()
		if err != nil || len(list.Segments) == 0 {
			continue
		}
		if best == nil || len(list.Segments) > len(best.Segments) {
			cp := list
			best = &cp
		}
	}
	if best == nil {
		return nil, errors.New("segment list not found on peers")
	}
	m.store.MergeRemoteSegmentList(best)
	return best, nil
}

// FetchDVRPlaylistP2P fetches a full DVR HLS playlist from peers when this edge node
// does not hold the complete retained segment timeline yet.
func (m *Mesh) FetchDVRPlaylistP2P(ctx context.Context, channelID string) (string, error) {
	if _, err := m.FetchSegmentListP2P(ctx, channelID); err == nil {
		if pl, ok := m.store.GetDVRPlaylist(channelID); ok {
			return pl, nil
		}
	}
	peers := m.ListPeers()
	for _, peer := range peers {
		url := fmt.Sprintf("%s/p2p/dvr-playlist/%s", peer.P2PURL, channelID)
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
		if err != nil {
			continue
		}
		if m.cfg.P2PSecret != "" {
			req.Header.Set("X-P2P-Secret", m.cfg.P2PSecret)
		}
		resp, err := m.client.Do(req)
		if err != nil {
			continue
		}
		if resp.StatusCode != http.StatusOK {
			_, _ = io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
			continue
		}
		raw, err := io.ReadAll(io.LimitReader(resp.Body, 4*1024*1024))
		resp.Body.Close()
		if err == nil && len(raw) > 0 {
			return string(raw), nil
		}
	}
	return "", errors.New("dvr playlist not found on peers")
}

func (m *Mesh) orderedCandidatesFor(segKey string) []PeerInfo {
	m.mu.RLock()
	defer m.mu.RUnlock()

	holderIDs := m.holders[segKey]
	var knownHolders []PeerInfo
	var others []PeerInfo

	now := time.Now().UnixMilli()
	for id, peer := range m.peers {
		if now-peer.LastSeen > peerExpireAfter.Milliseconds() {
			continue
		}
		if _, ok := holderIDs[id]; ok {
			knownHolders = append(knownHolders, *peer)
		} else {
			others = append(others, *peer)
		}
	}

	// Prefer non-origin holders (edge/hybrid) over origin so edge nodes relay among
	// themselves instead of all hammering the low-bandwidth origin, and shuffle within
	// similar 50ms latency buckets to balance load evenly.
	rankPeers := func(list []PeerInfo) {
		mathrand.Shuffle(len(list), func(i, j int) {
			list[i], list[j] = list[j], list[i]
		})
		sort.SliceStable(list, func(i, j int) bool {
			roleRank := func(r string) int {
				if r == "origin" {
					return 1
				}
				return 0
			}
			ri, rj := roleRank(list[i].Role), roleRank(list[j].Role)
			if ri != rj {
				return ri < rj
			}
			bi, bj := list[i].LatencyMs/50, list[j].LatencyMs/50
			return bi < bj
		})
	}
	rankPeers(knownHolders)
	rankPeers(others)

	return append(knownHolders, others...)
}

func (m *Mesh) recordHolder(segKey, nodeID string) {
	if nodeID == "" || nodeID == m.cfg.NodeID {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.holders[segKey] == nil {
		m.holders[segKey] = make(map[string]int64)
	}
	m.holders[segKey][nodeID] = time.Now().UnixMilli()
}

func (m *Mesh) markSeen(msgID string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, exists := m.seenMsgs[msgID]; exists {
		return false
	}
	m.seenMsgs[msgID] = time.Now().UnixMilli()
	return true
}

func (m *Mesh) pruneStaleState() {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := time.Now().UnixMilli()
	for id, ts := range m.seenMsgs {
		if now-ts > 120_000 {
			delete(m.seenMsgs, id)
		}
	}
	for key, holders := range m.holders {
		for nodeID, ts := range holders {
			if now-ts > 180_000 {
				delete(holders, nodeID)
			}
		}
		if len(holders) == 0 {
			delete(m.holders, key)
		}
	}
	for id, p := range m.peers {
		if now-p.LastSeen > (peerExpireAfter * 3).Milliseconds() {
			delete(m.peers, id)
		}
	}
}

func randomID() string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}
