package ingest_test

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/p2p-media/node/internal/config"
	"github.com/p2p-media/node/internal/ingest"
	"github.com/p2p-media/node/internal/media"
	"github.com/p2p-media/node/internal/p2p"
)

func TestSchedulerTriggersVODAndExpiresStale(t *testing.T) {
	dataDir := t.TempDir()
	cfg := &config.Config{
		NodeID:     "origin-sched",
		Role:       "origin",
		Region:     "test",
		DataDir:    dataDir,
		MaxCacheMB: 16,
	}
	store, err := media.NewStore(cfg.NodeID, cfg.Role, cfg.DataDir, cfg.MaxCacheMB)
	if err != nil {
		t.Fatalf("NewStore failed: %v", err)
	}
	mesh := p2p.NewMesh(cfg, store)
	mgr := ingest.NewManager(cfg, store, mesh)
	t.Cleanup(func() { mgr.StopAll() })
	sched := ingest.NewScheduler(store, mgr, mesh)

	assetPath := filepath.Join(store.AssetsDir(), "asset-test.mp4")
	if err := os.WriteFile(assetPath, []byte("dummy-mp4"), 0o644); err != nil {
		t.Fatal(err)
	}
	asset := store.AddAsset(&media.Asset{
		ID:           "asset-test",
		Filename:     "asset-test.mp4",
		OriginalName: "movie.mp4",
		Size:         9,
		Path:         assetPath,
	})

	cacheDir := store.VODCacheDir(asset.ID, "copy")
	if err := os.MkdirAll(cacheDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cacheDir, "vod_000000.ts"), bytes.Repeat([]byte{0x47, 0x01}, 512), 0o644); err != nil {
		t.Fatal(err)
	}
	pl := "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.000,\nvod_000000.ts\n#EXT-X-ENDLIST\n"
	if err := os.WriteFile(filepath.Join(cacheDir, "vod.m3u8"), []byte(pl), 0o644); err != nil {
		t.Fatal(err)
	}

	futureAt := time.Now().Add(5 * time.Minute).UnixMilli()
	futureSc, ch := store.AddSchedule(&media.Schedule{
		ChannelID:  "cinema-1",
		Title:      "今晚放映",
		SourceType: media.SourceVODLive,
		AssetID:    asset.ID,
		AssetName:  asset.OriginalName,
		Loop:       true,
		StartAt:    futureAt,
	})
	if ch == nil || ch.NextSchedule == nil || ch.NextSchedule.ID != futureSc.ID {
		t.Fatalf("expected NextSchedule=%s on channel, got %+v", futureSc.ID, ch)
	}

	dueSc, _ := store.AddSchedule(&media.Schedule{
		ChannelID:  "cinema-1",
		Title:      "立即触发场次",
		SourceType: media.SourceVODLive,
		AssetID:    asset.ID,
		AssetName:  asset.OriginalName,
		Loop:       true,
		StartAt:    time.Now().Add(-1 * time.Second).UnixMilli(),
	})

	staleSc, _ := store.AddSchedule(&media.Schedule{
		ChannelID:  "cinema-1",
		Title:      "过期场次",
		SourceType: media.SourceRTMP,
		StartAt:    time.Now().Add(-30 * time.Minute).UnixMilli(),
	})

	sched.Tick()

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		d, _ := store.GetSchedule(dueSc.ID)
		s, _ := store.GetSchedule(staleSc.ID)
		if d.Status != media.SchedulePending && s.Status != media.SchedulePending {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}

	gotDue, _ := store.GetSchedule(dueSc.ID)
	if gotDue.Status != media.ScheduleTriggered {
		t.Fatalf("expected due schedule status=triggered, got %s (err=%q)", gotDue.Status, gotDue.Error)
	}
	gotStale, _ := store.GetSchedule(staleSc.ID)
	if gotStale.Status != media.ScheduleFailed {
		t.Fatalf("expected stale schedule status=failed, got %s", gotStale.Status)
	}
	gotCh, _ := store.GetChannel("cinema-1")
	if !gotCh.Live || gotCh.SourceType != media.SourceVODLive {
		t.Fatalf("expected channel cinema-1 to be live vod_live after scheduled trigger, got %+v", gotCh)
	}
	if gotCh.NextSchedule == nil || gotCh.NextSchedule.ID != futureSc.ID {
		t.Fatalf("expected NextSchedule to advance to %s, got %+v", futureSc.ID, gotCh.NextSchedule)
	}
}

func TestSinglePlayVODCleansChannelSegmentsOnNaturalExit(t *testing.T) {
	dataDir := t.TempDir()
	cfg := &config.Config{
		NodeID:     "origin-vod-exit",
		Role:       "origin",
		Region:     "test",
		DataDir:    dataDir,
		MaxCacheMB: 16,
	}
	store, err := media.NewStore(cfg.NodeID, cfg.Role, cfg.DataDir, cfg.MaxCacheMB)
	if err != nil {
		t.Fatalf("NewStore failed: %v", err)
	}
	mesh := p2p.NewMesh(cfg, store)
	mgr := ingest.NewManager(cfg, store, mesh)
	t.Cleanup(func() { mgr.StopAll() })

	assetPath := filepath.Join(store.AssetsDir(), "asset-short.mp4")
	if err := os.WriteFile(assetPath, []byte("dummy-mp4"), 0o644); err != nil {
		t.Fatal(err)
	}
	asset := store.AddAsset(&media.Asset{
		ID:           "asset-short",
		Filename:     "asset-short.mp4",
		OriginalName: "short.mp4",
		Size:         9,
		Path:         assetPath,
	})

	cacheDir := store.VODCacheDir(asset.ID, "copy")
	if err := os.MkdirAll(cacheDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cacheDir, "vod_000000.ts"), bytes.Repeat([]byte{0x47, 0x02}, 512), 0o644); err != nil {
		t.Fatal(err)
	}
	pl := "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:1\n#EXTINF:0.500,\nvod_000000.ts\n#EXT-X-ENDLIST\n"
	if err := os.WriteFile(filepath.Join(cacheDir, "vod.m3u8"), []byte(pl), 0o644); err != nil {
		t.Fatal(err)
	}

	if _, err := mgr.StartVODLive("cinema-1", ingest.VODLiveOptions{AssetID: asset.ID, Loop: false}); err != nil {
		t.Fatalf("StartVODLive failed: %v", err)
	}

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		ch, _ := store.GetChannel("cinema-1")
		if !ch.Live {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}

	ch, _ := store.GetChannel("cinema-1")
	if ch.Live {
		t.Fatalf("expected single-play VOD channel to become idle")
	}
	if _, err := os.Stat(store.SegmentsDir("cinema-1")); !os.IsNotExist(err) {
		t.Fatalf("expected channel segments dir to be removed on natural exit, got err=%v", err)
	}
	if _, err := os.Stat(filepath.Join(cacheDir, "vod_000000.ts")); err != nil {
		t.Fatalf("expected reusable vod-cache to stay intact on exit: %v", err)
	}
}
