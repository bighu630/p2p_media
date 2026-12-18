package signaling

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"time"

	"github.com/p2p-media/node/internal/config"
	"github.com/p2p-media/node/internal/ingest"
	"github.com/p2p-media/node/internal/media"
	"github.com/p2p-media/node/internal/p2p"
)

type HeartbeatPayload struct {
	NodeID          string                `json:"nodeId"`
	Role            string                `json:"role"`
	Region          string                `json:"region"`
	PublicURL       string                `json:"publicUrl"`
	P2PURL          string                `json:"p2pUrl"`
	PeerCount       int                   `json:"peerCount"`
	Peers           []p2p.PeerInfo        `json:"peers"`
	FFmpegAvailable bool                  `json:"ffmpegAvailable"`
	Stats           media.StatsSnapshot   `json:"stats"`
	Channels        []media.PublicChannel `json:"channels"`
	Timestamp       int64                 `json:"timestamp"`
}

type Reporter struct {
	cfg    *config.Config
	store  *media.Store
	mesh   *p2p.Mesh
	ingest *ingest.Manager
	client *http.Client
}

func NewReporter(cfg *config.Config, store *media.Store, mesh *p2p.Mesh, ing *ingest.Manager) *Reporter {
	return &Reporter{
		cfg:    cfg,
		store:  store,
		mesh:   mesh,
		ingest: ing,
		client: &http.Client{Timeout: 5 * time.Second},
	}
}

func (r *Reporter) Start(ctx context.Context) {
	if r.cfg.SignalingURL == "" {
		log.Printf("[signaling] SIGNALING_URL not set; skipping Cloudflare Worker registry heartbeat")
		return
	}

	log.Printf("[signaling] reporting node heartbeats to %s", r.cfg.SignalingURL)
	go func() {
		r.sendOnce(ctx)
		ticker := time.NewTicker(10 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				r.sendOnce(ctx)
			}
		}
	}()
}

func (r *Reporter) sendOnce(ctx context.Context) {
	peers := r.mesh.ListPeers()
	payload := HeartbeatPayload{
		NodeID:          r.cfg.NodeID,
		Role:            r.cfg.Role,
		Region:          r.cfg.Region,
		PublicURL:       r.cfg.PublicURL,
		P2PURL:          r.cfg.P2PURL,
		PeerCount:       len(peers),
		Peers:           peers,
		FFmpegAvailable: r.ingest.FFmpegAvailable(),
		Stats:           r.store.Stats(),
		Channels:        r.store.ListPublicChannels(),
		Timestamp:       time.Now().UnixMilli(),
	}

	raw, err := json.Marshal(payload)
	if err != nil {
		return
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, r.cfg.SignalingURL+"/api/internal/nodes/heartbeat", bytes.NewReader(raw))
	if err != nil {
		return
	}
	req.Header.Set("Content-Type", "application/json")
	if r.cfg.AdminToken != "" {
		req.Header.Set("Authorization", "Bearer "+r.cfg.AdminToken)
	}

	resp, err := r.client.Do(req)
	if err != nil {
		return
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, resp.Body)
}
