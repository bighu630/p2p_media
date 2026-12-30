package server

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/p2p-media/node/internal/config"
	"github.com/p2p-media/node/internal/ingest"
	"github.com/p2p-media/node/internal/media"
	"github.com/p2p-media/node/internal/p2p"
)

type Server struct {
	cfg    *config.Config
	store  *media.Store
	mesh   *p2p.Mesh
	ingest *ingest.Manager
	mux    *http.ServeMux
}

func New(cfg *config.Config, store *media.Store, mesh *p2p.Mesh, ing *ingest.Manager) *Server {
	s := &Server{
		cfg:    cfg,
		store:  store,
		mesh:   mesh,
		ingest: ing,
		mux:    http.NewServeMux(),
	}
	s.registerRoutes()
	return s
}

func (s *Server) Handler() http.Handler {
	return corsMiddleware(s.mux)
}

func (s *Server) registerRoutes() {
	// Health & public telemetry
	s.mux.HandleFunc("GET /health", s.handleHealth)
	s.mux.HandleFunc("GET /api/v1/node/info", s.handleNodeInfo)
	s.mux.HandleFunc("GET /api/v1/channels", s.handleListChannels)

	// Viewer HLS Edge & DVR Resource List endpoints (with transparent backend P2P fallback)
	s.mux.HandleFunc("GET /api/v1/channels/{channel}/segments", s.handleListChannelSegments)
	s.mux.HandleFunc("GET /hls/{channel}/index.m3u8", s.handleHLSPlaylist)
	s.mux.HandleFunc("GET /hls/{channel}/dvr.m3u8", s.handleHLSDVRPlaylist)
	s.mux.HandleFunc("GET /hls/{channel}/{filename}", s.handleHLSSegment)

	// Backend-to-Backend P2P Mesh RPC endpoints
	s.mux.HandleFunc("POST /p2p/handshake", s.withP2PAuth(s.handleP2PHandshake))
	s.mux.HandleFunc("POST /p2p/gossip", s.withP2PAuth(s.handleP2PGossip))
	s.mux.HandleFunc("GET /p2p/peers", s.withP2PAuth(s.handleP2PPeers))
	s.mux.HandleFunc("GET /p2p/segments/{channel}/{filename}", s.withP2PAuth(s.handleP2PGetSegment))
	s.mux.HandleFunc("GET /p2p/playlist/{channel}", s.withP2PAuth(s.handleP2PGetPlaylist))
	s.mux.HandleFunc("GET /p2p/dvr-playlist/{channel}", s.withP2PAuth(s.handleP2PGetDVRPlaylist))
	s.mux.HandleFunc("GET /p2p/segments-list/{channel}", s.withP2PAuth(s.handleP2PGetSegmentList))
	s.mux.HandleFunc("GET /p2p/assets/{assetId}", s.withP2PAuth(s.handleP2PGetAsset))

	// Direct HTTP Push Ingest (supports remote FFmpeg `-f hls -method PUT` or custom encoders)
	s.mux.HandleFunc("PUT /api/v1/ingest/{channel}/playlist", s.handleIngestPlaylist)
	s.mux.HandleFunc("PUT /api/v1/ingest/{channel}/segment/{filename}", s.handleIngestSegment)

	// Admin API endpoints
	s.mux.HandleFunc("GET /api/v1/admin/cluster", s.withAdminAuth(s.handleAdminCluster))
	s.mux.HandleFunc("GET /api/v1/admin/channels", s.withAdminAuth(s.handleAdminListChannels))
	s.mux.HandleFunc("POST /api/v1/admin/channels", s.withAdminAuth(s.handleAdminCreateChannel))
	s.mux.HandleFunc("DELETE /api/v1/admin/channels/{channel}", s.withAdminAuth(s.handleAdminDeleteChannel))

	s.mux.HandleFunc("GET /api/v1/admin/assets", s.withAdminAuth(s.handleAdminListAssets))
	s.mux.HandleFunc("POST /api/v1/admin/assets/upload", s.withAdminAuth(s.handleAdminUploadAsset))
	s.mux.HandleFunc("DELETE /api/v1/admin/assets/{assetId}", s.withAdminAuth(s.handleAdminDeleteAsset))

	s.mux.HandleFunc("POST /api/v1/admin/channels/{channel}/broadcast/vod", s.withAdminAuth(s.handleAdminStartVOD))
	s.mux.HandleFunc("POST /api/v1/admin/channels/{channel}/ingest/rtmp", s.withAdminAuth(s.handleAdminStartRTMP))
	s.mux.HandleFunc("POST /api/v1/admin/channels/{channel}/ingest/srt", s.withAdminAuth(s.handleAdminStartSRT))
	s.mux.HandleFunc("POST /api/v1/admin/channels/{channel}/stop", s.withAdminAuth(s.handleAdminStopChannel))
	s.mux.HandleFunc("POST /api/v1/admin/peers/connect", s.withAdminAuth(s.handleAdminConnectPeer))
	s.mux.HandleFunc("GET /api/v1/admin/schedules", s.withAdminAuth(s.handleAdminListSchedules))
	s.mux.HandleFunc("POST /api/v1/admin/schedules", s.withAdminAuth(s.handleAdminCreateSchedule))
	s.mux.HandleFunc("DELETE /api/v1/admin/schedules/{scheduleId}", s.withAdminAuth(s.handleAdminDeleteSchedule))
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"status":  "ok",
		"nodeId":  s.cfg.NodeID,
		"role":    s.cfg.Role,
		"version": config.Version,
		"commit":  config.Commit,
		"time":    time.Now().UnixMilli(),
	})
}

func (s *Server) handleNodeInfo(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"nodeId":          s.cfg.NodeID,
		"role":            s.cfg.Role,
		"version":         config.Version,
		"commit":          config.Commit,
		"buildTime":       config.BuildTime,
		"region":          s.cfg.Region,
		"publicUrl":       s.cfg.PublicURL,
		"p2pUrl":          s.cfg.P2PURL,
		"ffmpegAvailable": s.ingest.FFmpegAvailable(),
		"rtmpPort":        s.cfg.RTMPPort,
		"srtPort":         s.cfg.SRTPort,
		"ingestHost":      s.cfg.IngestPublicHost,
		"peers":           s.mesh.ListPeers(),
		"stats":           s.store.Stats(),
	})
}

func (s *Server) handleListChannels(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"nodeId":   s.cfg.NodeID,
		"channels": s.store.ListPublicChannels(),
	})
}

func (s *Server) handleHLSPlaylist(w http.ResponseWriter, r *http.Request) {
	channelID := r.PathValue("channel")
	s.store.TouchChannelViewer(channelID)
	pl, ok := s.store.GetPlaylist(channelID)
	cacheStatus := "HIT"
	if !ok {
		cacheStatus = "P2P-FETCH"
		fetched, err := s.mesh.FetchPlaylistP2P(r.Context(), channelID)
		if err != nil {
			http.Error(w, "playlist not available (channel may be offline)", http.StatusNotFound)
			return
		}
		pl = fetched
	}

	w.Header().Set("Content-Type", "application/vnd.apple.mpegurl")
	w.Header().Set("Cache-Control", "no-cache, no-store, must-revalidate")
	w.Header().Set("X-Served-By", s.cfg.NodeID)
	w.Header().Set("X-Cache-Status", cacheStatus)
	_, _ = w.Write([]byte(pl))
}

func (s *Server) handleHLSDVRPlaylist(w http.ResponseWriter, r *http.Request) {
	channelID := r.PathValue("channel")
	s.store.TouchChannelViewer(channelID)
	// Edge nodes sync authoritative segment list from peers if they may be missing older segments
	if s.cfg.Role == "edge" {
		s.mesh.EnsureSegmentListSynced(r.Context(), channelID)
	}
	pl, ok := s.store.GetDVRPlaylist(channelID)
	cacheStatus := "HIT"
	if !ok {
		cacheStatus = "P2P-FETCH"
		fetched, err := s.mesh.FetchDVRPlaylistP2P(r.Context(), channelID)
		if err != nil {
			http.Error(w, "dvr playlist not available", http.StatusNotFound)
			return
		}
		pl = fetched
	}

	w.Header().Set("Content-Type", "application/vnd.apple.mpegurl")
	w.Header().Set("Cache-Control", "no-cache, no-store, must-revalidate")
	w.Header().Set("X-Served-By", s.cfg.NodeID)
	w.Header().Set("X-Cache-Status", cacheStatus)
	_, _ = w.Write([]byte(pl))
}

func (s *Server) handleListChannelSegments(w http.ResponseWriter, r *http.Request) {
	channelID := r.PathValue("channel")
	s.store.TouchChannelViewer(channelID)
	if s.cfg.Role == "edge" {
		s.mesh.EnsureSegmentListSynced(r.Context(), channelID)
	}
	list, ok := s.store.GetChannelSegments(channelID)
	if !ok || list.TotalSegments == 0 {
		if fetched, err := s.mesh.FetchSegmentListP2P(r.Context(), channelID); err == nil {
			list = fetched
			ok = true
		}
	}
	if !ok {
		http.Error(w, "channel segments not available", http.StatusNotFound)
		return
	}
	w.Header().Set("Cache-Control", "no-cache, no-store, must-revalidate")
	w.Header().Set("X-Served-By", s.cfg.NodeID)
	writeJSON(w, http.StatusOK, list)
}

func (s *Server) handleHLSSegment(w http.ResponseWriter, r *http.Request) {
	channelID := r.PathValue("channel")
	s.store.TouchChannelViewer(channelID)
	filename := r.PathValue("filename")
	if !isSafeFilename(filename) {
		http.Error(w, "invalid segment filename", http.StatusBadRequest)
		return
	}

	seg, ok := s.store.GetSegment(channelID, filename)
	cacheStatus := "HIT"
	if !ok {
		cacheStatus = "P2P-FETCH"
		fetched, err := s.mesh.FetchSegmentP2P(r.Context(), channelID, filename, 0, 2.0, 0)
		if err != nil {
			http.Error(w, "segment not found", http.StatusNotFound)
			return
		}
		seg = fetched
	}

	s.store.RecordHTTPServed(int64(len(seg.Data)))
	w.Header().Set("Content-Type", seg.ContentType)
	w.Header().Set("Content-Length", strconv.Itoa(len(seg.Data)))
	w.Header().Set("Cache-Control", "public, max-age=300")
	w.Header().Set("X-Served-By", s.cfg.NodeID)
	w.Header().Set("X-Cache-Status", cacheStatus)
	if seg.FetchedViaP2P {
		w.Header().Set("X-P2P-Fetched", "true")
	}
	_, _ = w.Write(seg.Data)
}

func (s *Server) handleP2PHandshake(w http.ResponseWriter, r *http.Request) {
	var req p2p.HandshakeRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 2*1024*1024)).Decode(&req); err != nil {
		http.Error(w, "invalid handshake body", http.StatusBadRequest)
		return
	}
	resp := s.mesh.HandleHandshake(req)
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleP2PGossip(w http.ResponseWriter, r *http.Request) {
	var msg p2p.GossipMessage
	if err := json.NewDecoder(io.LimitReader(r.Body, 2*1024*1024)).Decode(&msg); err != nil {
		http.Error(w, "invalid gossip payload", http.StatusBadRequest)
		return
	}
	s.mesh.HandleGossip(msg)
	w.WriteHeader(http.StatusAccepted)
}

func (s *Server) handleP2PPeers(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"self":  s.mesh.SelfInfo(),
		"peers": s.mesh.ListPeers(),
	})
}

func (s *Server) handleP2PGetSegment(w http.ResponseWriter, r *http.Request) {
	channelID := r.PathValue("channel")
	filename := r.PathValue("filename")
	if !isSafeFilename(filename) {
		http.Error(w, "invalid filename", http.StatusBadRequest)
		return
	}
	seg, ok := s.store.GetSegment(channelID, filename)
	if !ok {
		http.Error(w, "segment not held by this peer", http.StatusNotFound)
		return
	}
	s.store.RecordP2PSent(int64(len(seg.Data)))
	w.Header().Set("Content-Type", seg.ContentType)
	w.Header().Set("X-Served-By", s.cfg.NodeID)
	_, _ = w.Write(seg.Data)
}

func (s *Server) handleP2PGetPlaylist(w http.ResponseWriter, r *http.Request) {
	channelID := r.PathValue("channel")
	pl, ok := s.store.GetPlaylist(channelID)
	if !ok {
		http.Error(w, "playlist not held", http.StatusNotFound)
		return
	}
	w.Header().Set("Content-Type", "application/vnd.apple.mpegurl")
	_, _ = w.Write([]byte(pl))
}

func (s *Server) handleP2PGetDVRPlaylist(w http.ResponseWriter, r *http.Request) {
	channelID := r.PathValue("channel")
	pl, ok := s.store.GetDVRPlaylist(channelID)
	if !ok {
		http.Error(w, "dvr playlist not held", http.StatusNotFound)
		return
	}
	w.Header().Set("Content-Type", "application/vnd.apple.mpegurl")
	_, _ = w.Write([]byte(pl))
}

func (s *Server) handleP2PGetSegmentList(w http.ResponseWriter, r *http.Request) {
	channelID := r.PathValue("channel")
	list, ok := s.store.GetChannelSegments(channelID)
	if !ok || list.TotalSegments == 0 {
		http.Error(w, "segment list not held", http.StatusNotFound)
		return
	}
	writeJSON(w, http.StatusOK, list)
}

func (s *Server) handleP2PGetAsset(w http.ResponseWriter, r *http.Request) {
	assetID := r.PathValue("assetId")
	asset, ok := s.store.GetAsset(assetID)
	if !ok {
		http.Error(w, "asset not found", http.StatusNotFound)
		return
	}
	http.ServeFile(w, r, asset.Path)
}

func (s *Server) handleIngestPlaylist(w http.ResponseWriter, r *http.Request) {
	channelID := r.PathValue("channel")
	if !s.authorizeIngest(r, channelID) {
		http.Error(w, "unauthorized ingest", http.StatusUnauthorized)
		return
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, 1024*1024))
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	if err := s.ingest.IngestHTTPPushPlaylist(channelID, string(raw)); err != nil {
		http.Error(w, err.Error(), http.StatusNotFound)
		return
	}
	w.WriteHeader(http.StatusOK)
}

func (s *Server) handleIngestSegment(w http.ResponseWriter, r *http.Request) {
	channelID := r.PathValue("channel")
	filename := r.PathValue("filename")
	if !isSafeFilename(filename) {
		http.Error(w, "invalid filename", http.StatusBadRequest)
		return
	}
	if !s.authorizeIngest(r, channelID) {
		http.Error(w, "unauthorized ingest", http.StatusUnauthorized)
		return
	}
	data, err := io.ReadAll(io.LimitReader(r.Body, 32*1024*1024))
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	seg, err := s.ingest.IngestHTTPPushSegment(channelID, filename, data, r.Header.Get("Content-Type"))
	if err != nil {
		http.Error(w, err.Error(), http.StatusNotFound)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"channelId": seg.ChannelID,
		"filename":  seg.Filename,
		"seq":       seg.Seq,
		"size":      len(seg.Data),
	})
}

func (s *Server) handleAdminCluster(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"self":            s.mesh.SelfInfo(),
		"ffmpegAvailable": s.ingest.FFmpegAvailable(),
		"rtmpPort":        s.cfg.RTMPPort,
		"srtPort":         s.cfg.SRTPort,
		"ingestHost":      s.cfg.IngestPublicHost,
		"peers":           s.mesh.ListPeers(),
		"jobs":            s.ingest.ListJobs(),
		"stats":           s.store.Stats(),
	})
}

func (s *Server) handleAdminListChannels(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"channels": s.store.ListChannels(),
	})
}

func (s *Server) handleAdminCreateChannel(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ID          string `json:"id"`
		Name        string `json:"name"`
		Description string `json:"description"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&body); err != nil {
		http.Error(w, "invalid JSON", http.StatusBadRequest)
		return
	}
	if strings.TrimSpace(body.Name) == "" {
		http.Error(w, "channel name is required", http.StatusBadRequest)
		return
	}
	ch := s.store.PutChannel(&media.Channel{
		ID:           body.ID,
		Name:         strings.TrimSpace(body.Name),
		Description:  strings.TrimSpace(body.Description),
		SourceType:   media.SourceIdle,
		OriginNodeID: s.cfg.NodeID,
	})
	s.mesh.AnnounceChannel(ch)
	writeJSON(w, http.StatusCreated, ch)
}

func (s *Server) handleAdminDeleteChannel(w http.ResponseWriter, r *http.Request) {
	channelID := r.PathValue("channel")
	s.ingest.Stop(channelID)
	if !s.store.DeleteChannel(channelID) {
		http.Error(w, "channel not found", http.StatusNotFound)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": channelID})
}

func (s *Server) handleAdminListAssets(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"assets": s.store.ListAssets(),
	})
}

func (s *Server) handleAdminUploadAsset(w http.ResponseWriter, r *http.Request) {
	mr, err := r.MultipartReader()
	if err != nil {
		http.Error(w, "expected multipart/form-data upload: "+err.Error(), http.StatusBadRequest)
		return
	}

	for {
		part, err := mr.NextPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			http.Error(w, "failed reading multipart stream: "+err.Error(), http.StatusBadRequest)
			return
		}
		if part.FormName() != "file" {
			_ = part.Close()
			continue
		}

		origName := filepath.Base(part.FileName())
		if origName == "" || origName == "." {
			origName = "video.mp4"
		}
		ext := strings.ToLower(filepath.Ext(origName))
		if ext == "" {
			ext = ".mp4"
		}

		assetID := "asset-" + randomHex(6)
		storedName := assetID + ext
		dstPath := filepath.Join(s.store.AssetsDir(), storedName)
		tmpPath := dstPath + ".tmp." + randomHex(4)

		dst, err := os.Create(tmpPath)
		if err != nil {
			_ = part.Close()
			http.Error(w, "failed creating asset file: "+err.Error(), http.StatusInternalServerError)
			return
		}

		n, copyErr := io.Copy(dst, part)
		closeErr := dst.Close()
		_ = part.Close()
		if copyErr != nil || closeErr != nil {
			_ = os.Remove(tmpPath)
			http.Error(w, "failed writing uploaded file", http.StatusInternalServerError)
			return
		}
		if err := os.Rename(tmpPath, dstPath); err != nil {
			_ = os.Remove(tmpPath)
			http.Error(w, "failed finalizing uploaded file", http.StatusInternalServerError)
			return
		}

		asset := s.store.AddAsset(&media.Asset{
			ID:           assetID,
			Filename:     storedName,
			OriginalName: origName,
			Size:         n,
			UploadedAt:   time.Now().UnixMilli(),
			NodeID:       s.cfg.NodeID,
			Path:         dstPath,
		})
		writeJSON(w, http.StatusCreated, asset)
		return
	}

	http.Error(w, "missing form field 'file'", http.StatusBadRequest)
}

func (s *Server) handleAdminDeleteAsset(w http.ResponseWriter, r *http.Request) {
	assetID := r.PathValue("assetId")
	asset, ok := s.store.DeleteAsset(assetID)
	if !ok {
		http.Error(w, "asset not found", http.StatusNotFound)
		return
	}
	_ = os.Remove(asset.Path)
	s.store.ClearAssetCache(assetID)
	writeJSON(w, http.StatusOK, map[string]any{"deleted": assetID})
}

func (s *Server) handleAdminStartVOD(w http.ResponseWriter, r *http.Request) {
	channelID := r.PathValue("channel")
	var opts ingest.VODLiveOptions
	if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&opts); err != nil {
		http.Error(w, "invalid JSON", http.StatusBadRequest)
		return
	}
	job, err := s.ingest.StartVODLive(channelID, opts)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	writeJSON(w, http.StatusOK, job)
}

func (s *Server) handleAdminStartRTMP(w http.ResponseWriter, r *http.Request) {
	channelID := r.PathValue("channel")
	var opts ingest.LiveListenOptions
	_ = json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&opts)
	job, err := s.ingest.StartRTMPListen(channelID, opts)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	writeJSON(w, http.StatusOK, job)
}

func (s *Server) handleAdminStartSRT(w http.ResponseWriter, r *http.Request) {
	channelID := r.PathValue("channel")
	var opts ingest.LiveListenOptions
	_ = json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&opts)
	job, err := s.ingest.StartSRTListen(channelID, opts)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	writeJSON(w, http.StatusOK, job)
}

func (s *Server) handleAdminStopChannel(w http.ResponseWriter, r *http.Request) {
	channelID := r.PathValue("channel")
	s.ingest.Stop(channelID)
	writeJSON(w, http.StatusOK, map[string]any{"stopped": channelID})
}

func (s *Server) handleAdminConnectPeer(w http.ResponseWriter, r *http.Request) {
	var body struct {
		PeerURL string `json:"peerUrl"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&body); err != nil || strings.TrimSpace(body.PeerURL) == "" {
		http.Error(w, "peerUrl is required", http.StatusBadRequest)
		return
	}
	if err := s.mesh.DialPeer(r.Context(), body.PeerURL); err != nil {
		http.Error(w, fmt.Sprintf("failed to connect to peer: %v", err), http.StatusBadGateway)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"connected": body.PeerURL,
		"peers":     s.mesh.ListPeers(),
	})
}

func (s *Server) handleAdminListSchedules(w http.ResponseWriter, r *http.Request) {
	channelID := strings.TrimSpace(r.URL.Query().Get("channelId"))
	writeJSON(w, http.StatusOK, map[string]any{
		"schedules": s.store.ListSchedules(channelID),
		"serverNow": time.Now().UnixMilli(),
	})
}

func (s *Server) handleAdminCreateSchedule(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ChannelID  string           `json:"channelId"`
		Title      string           `json:"title"`
		SourceType media.SourceType `json:"sourceType"`
		AssetID    string           `json:"assetId"`
		Loop       bool             `json:"loop"`
		Transcode  bool             `json:"transcode"`
		Port       int              `json:"port"`
		StartAt    int64            `json:"startAt"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&body); err != nil {
		http.Error(w, "invalid JSON", http.StatusBadRequest)
		return
	}
	body.ChannelID = strings.TrimSpace(body.ChannelID)
	if body.ChannelID == "" {
		http.Error(w, "channelId is required", http.StatusBadRequest)
		return
	}
	if _, ok := s.store.GetChannel(body.ChannelID); !ok {
		http.Error(w, "channel not found", http.StatusNotFound)
		return
	}
	if body.StartAt <= time.Now().UnixMilli()-5000 {
		http.Error(w, "startAt must be in the future", http.StatusBadRequest)
		return
	}

	var assetName string
	switch body.SourceType {
	case media.SourceVODLive:
		asset, ok := s.store.GetAsset(body.AssetID)
		if !ok {
			http.Error(w, "asset not found on this node", http.StatusNotFound)
			return
		}
		assetName = asset.OriginalName
	case media.SourceRTMP, media.SourceSRT:
		// valid live ingest schedule
	default:
		http.Error(w, "sourceType must be vod_live, rtmp, or srt", http.StatusBadRequest)
		return
	}

	sc, updatedCh := s.store.AddSchedule(&media.Schedule{
		ChannelID:  body.ChannelID,
		Title:      strings.TrimSpace(body.Title),
		SourceType: body.SourceType,
		AssetID:    body.AssetID,
		AssetName:  assetName,
		Loop:       body.Loop,
		Transcode:  body.Transcode,
		Port:       body.Port,
		StartAt:    body.StartAt,
		Status:     media.SchedulePending,
	})
	if updatedCh != nil {
		s.mesh.AnnounceChannel(updatedCh)
	}
	writeJSON(w, http.StatusCreated, sc)
}

func (s *Server) handleAdminDeleteSchedule(w http.ResponseWriter, r *http.Request) {
	schedID := r.PathValue("scheduleId")
	_, updatedCh, ok := s.store.DeleteSchedule(schedID)
	if !ok {
		http.Error(w, "schedule not found", http.StatusNotFound)
		return
	}
	if updatedCh != nil {
		s.mesh.AnnounceChannel(updatedCh)
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": schedID})
}

func (s *Server) withAdminAuth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if s.cfg.AdminToken == "" {
			next(w, r)
			return
		}
		auth := r.Header.Get("Authorization")
		if auth != "Bearer "+s.cfg.AdminToken {
			http.Error(w, "unauthorized: invalid admin token", http.StatusUnauthorized)
			return
		}
		next(w, r)
	}
}

func (s *Server) withP2PAuth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if s.cfg.P2PSecret != "" && r.Header.Get("X-P2P-Secret") != s.cfg.P2PSecret {
			http.Error(w, "unauthorized p2p peer", http.StatusUnauthorized)
			return
		}
		next(w, r)
	}
}

func (s *Server) authorizeIngest(r *http.Request, channelID string) bool {
	if s.cfg.AdminToken != "" && r.Header.Get("Authorization") == "Bearer "+s.cfg.AdminToken {
		return true
	}
	ch, ok := s.store.GetChannel(channelID)
	if !ok {
		return false
	}
	key := r.Header.Get("X-Stream-Key")
	if key == "" {
		key = r.URL.Query().Get("key")
	}
	return key != "" && key == ch.StreamKey
}

func corsMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Stream-Key, X-P2P-Secret")
		w.Header().Set("Access-Control-Expose-Headers", "Content-Length, X-Served-By, X-Cache-Status, X-P2P-Fetched")
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func isSafeFilename(name string) bool {
	if name == "" || strings.Contains(name, "..") || strings.ContainsAny(name, `/\`) {
		return false
	}
	return true
}

func randomHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}
