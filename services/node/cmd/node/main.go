package main

import (
	"context"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/p2p-media/node/internal/config"
	"github.com/p2p-media/node/internal/ingest"
	"github.com/p2p-media/node/internal/media"
	"github.com/p2p-media/node/internal/p2p"
	"github.com/p2p-media/node/internal/server"
	"github.com/p2p-media/node/internal/signaling"
)

func main() {
	cfg := config.Load()
	if cfg.ShowVersion {
		fmt.Printf("p2p-node version=%s commit=%s built=%s\n", config.Version, config.Commit, config.BuildTime)
		return
	}

	store, err := media.NewStore(cfg.NodeID, cfg.Role, cfg.DataDir, cfg.MaxCacheMB)
	if err != nil {
		log.Fatalf("failed to initialize media store: %v", err)
	}
	store.SetMaxDiskCacheBytes(int64(cfg.MaxDiskCacheMB) * 1024 * 1024)
	store.SetMaxVODCacheBytes(int64(cfg.MaxVODCacheMB) * 1024 * 1024)
	store.SetLiveWindowSec(float64(cfg.LiveDVRSec))

	mesh := p2p.NewMesh(cfg, store)
	ingMgr := ingest.NewManager(cfg, store, mesh)
	mesh.OnRemoteTakeover = func(channelID string) { ingMgr.StopLocal(channelID) }
	scheduler := ingest.NewScheduler(store, ingMgr, mesh)
	reporter := signaling.NewReporter(cfg, store, mesh, ingMgr)
	srv := server.New(cfg, store, mesh, ingMgr)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	store.StartCleanupLoop(ctx, ingMgr.ActiveVODCacheKeys)
	mesh.Start(ctx)
	scheduler.Start(ctx)
	reporter.Start(ctx)

	httpServer := &http.Server{
		Addr:              cfg.ListenAddr,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	go func() {
		log.Printf("[node:%s] version=%s commit=%s role=%s region=%s listening on %s (public=%s p2p=%s ffmpeg=%v)",
			cfg.NodeID, config.Version, config.Commit, cfg.Role, cfg.Region, cfg.ListenAddr, cfg.PublicURL, cfg.P2PURL, ingMgr.FFmpegAvailable())
		if err := httpServer.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("http server error: %v", err)
		}
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	<-sigCh

	log.Printf("[node:%s] shutting down gracefully...", cfg.NodeID)
	cancel()
	ingMgr.StopAll()

	shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer shutdownCancel()
	_ = httpServer.Shutdown(shutdownCtx)
}
