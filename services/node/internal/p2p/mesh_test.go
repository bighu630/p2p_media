package p2p_test

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/p2p-media/node/internal/config"
	"github.com/p2p-media/node/internal/ingest"
	"github.com/p2p-media/node/internal/media"
	"github.com/p2p-media/node/internal/p2p"
	"github.com/p2p-media/node/internal/server"
)

type testNode struct {
	cfg    *config.Config
	store  *media.Store
	mesh   *p2p.Mesh
	ingest *ingest.Manager
	ts     *httptest.Server
}

func startTestNode(t *testing.T, id, role string, prefetch bool, bootstrap []string) *testNode {
	t.Helper()
	cfg := &config.Config{
		NodeID:           id,
		Role:             role,
		Region:           "test",
		AdminToken:       "test-token",
		P2PSecret:        "test-secret",
		DataDir:          t.TempDir(),
		MaxCacheMB:       16,
		PrefetchSegments: prefetch,
		BootstrapPeers:   bootstrap,
	}
	store, err := media.NewStore(cfg.NodeID, cfg.Role, cfg.DataDir, cfg.MaxCacheMB)
	if err != nil {
		t.Fatalf("NewStore failed: %v", err)
	}
	mesh := p2p.NewMesh(cfg, store)
	ing := ingest.NewManager(cfg, store, mesh)
	srv := server.New(cfg, store, mesh, ing)
	ts := httptest.NewServer(srv.Handler())
	cfg.PublicURL = ts.URL
	cfg.P2PURL = ts.URL

	t.Cleanup(func() {
		ing.StopAll()
		ts.Close()
	})
	return &testNode{cfg: cfg, store: store, mesh: mesh, ingest: ing, ts: ts}
}

func TestThreeNodeBackendP2PMeshReplication(t *testing.T) {
	ctx := context.Background()

	// Origin A -> Edge B (prefetch=true) -> Edge C (prefetch=false, on-demand P2P pull)
	nodeA := startTestNode(t, "origin-a", "origin", false, nil)
	nodeB := startTestNode(t, "edge-b", "edge", true, []string{nodeA.ts.URL})
	nodeC := startTestNode(t, "edge-c", "edge", false, []string{nodeB.ts.URL})

	if err := nodeB.mesh.DialPeer(ctx, nodeA.ts.URL); err != nil {
		t.Fatalf("nodeB dial nodeA failed: %v", err)
	}
	if err := nodeC.mesh.DialPeer(ctx, nodeB.ts.URL); err != nil {
		t.Fatalf("nodeC dial nodeB failed: %v", err)
	}

	// Wait briefly for transitive discovery (nodeC learns nodeA via nodeB)
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if nodeC.mesh.HasPeer("origin-a") && nodeA.mesh.HasPeer("edge-b") {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	if !nodeC.mesh.HasPeer("origin-a") {
		t.Fatalf("expected transitive discovery: nodeC should discover origin-a via edge-b")
	}

	// Push an HLS segment to origin-a via HTTP ingest API
	payload := bytes.Repeat([]byte{0x47, 0x40, 0x00, 0x10}, 512) // synthetic MPEG-TS sync bytes
	req, _ := http.NewRequest(http.MethodPut, nodeA.ts.URL+"/api/v1/ingest/cinema-1/segment/seg_000001.ts", bytes.NewReader(payload))
	req.Header.Set("Authorization", "Bearer test-token")
	req.Header.Set("Content-Type", "video/mp2t")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("ingest segment failed: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on ingest, got %d", resp.StatusCode)
	}

	// Edge B has prefetch=true, so it should receive gossip and prefetch seg_000001.ts via P2P
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if nodeB.store.HasSegment("cinema-1", "seg_000001.ts") {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	if !nodeB.store.HasSegment("cinema-1", "seg_000001.ts") {
		t.Fatalf("expected edge-b to prefetch seg_000001.ts via P2P gossip")
	}
	if nodeB.store.Stats().P2PReceivedBytes != int64(len(payload)) {
		t.Fatalf("expected edge-b P2PReceivedBytes=%d, got %d", len(payload), nodeB.store.Stats().P2PReceivedBytes)
	}

	// Edge C has prefetch=false; viewer requests /hls/cinema-1/seg_000001.ts from Edge C -> on-demand P2P pull!
	viewerResp, err := http.Get(nodeC.ts.URL + "/hls/cinema-1/seg_000001.ts")
	if err != nil {
		t.Fatalf("viewer fetch from edge-c failed: %v", err)
	}
	gotBody, _ := io.ReadAll(viewerResp.Body)
	viewerResp.Body.Close()

	if viewerResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 from edge-c, got %d", viewerResp.StatusCode)
	}
	if !bytes.Equal(gotBody, payload) {
		t.Fatalf("segment bytes mismatch on edge-c")
	}
	if viewerResp.Header.Get("X-Cache-Status") != "P2P-FETCH" {
		t.Fatalf("expected X-Cache-Status=P2P-FETCH, got %q", viewerResp.Header.Get("X-Cache-Status"))
	}

	// Playlist on edge-c should also be served via gossip or P2P pull
	plResp, err := http.Get(nodeC.ts.URL + "/hls/cinema-1/index.m3u8")
	if err != nil {
		t.Fatalf("playlist fetch from edge-c failed: %v", err)
	}
	plBody, _ := io.ReadAll(plResp.Body)
	plResp.Body.Close()
	if plResp.StatusCode != http.StatusOK || !bytes.Contains(plBody, []byte("seg_000001.ts")) {
		t.Fatalf("unexpected playlist from edge-c (%d): %s", plResp.StatusCode, string(plBody))
	}
}
