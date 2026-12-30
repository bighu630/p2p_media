package media_test

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/p2p-media/node/internal/media"
)

func TestDiskCacheQuotaEvictionAndRAMOnlyMode(t *testing.T) {
	dataDir := t.TempDir()
	// Small RAM cache (1MB) + tiny disk quota (3072 bytes = 3 segments of 1024B).
	store, err := media.NewStore("edge-quota", "edge", dataDir, 1)
	if err != nil {
		t.Fatalf("NewStore failed: %v", err)
	}
	store.SetMaxDiskCacheBytes(3072)

	for i := range 5 {
		store.PutSegment(&media.Segment{
			ChannelID: "cinema-1",
			Filename:  fmt.Sprintf("seg_%06d.ts", i),
			Seq:       int64(i),
			Duration:  2.0,
			Data:      bytes.Repeat([]byte{byte(i + 1)}, 1024),
		})
	}

	st := store.Stats()
	if st.DiskCacheUsedBytes != 3072 || st.DiskCacheMaxBytes != 3072 {
		t.Fatalf("expected DiskCacheUsed=3072 Max=3072, got used=%d max=%d", st.DiskCacheUsedBytes, st.DiskCacheMaxBytes)
	}

	segDir := store.SegmentsDir("cinema-1")
	for _, evicted := range []string{"seg_000000.ts", "seg_000001.ts"} {
		if _, err := os.Stat(filepath.Join(segDir, evicted)); !os.IsNotExist(err) {
			t.Fatalf("expected %s to be evicted from disk, err=%v", evicted, err)
		}
	}
	for _, kept := range []string{"seg_000002.ts", "seg_000003.ts", "seg_000004.ts"} {
		if _, err := os.Stat(filepath.Join(segDir, kept)); err != nil {
			t.Fatalf("expected %s to remain on disk: %v", kept, err)
		}
	}

	// Switching to RAM-only (0 bytes disk quota) immediately clears disk files.
	store.SetMaxDiskCacheBytes(0)
	if got := store.Stats().DiskCacheUsedBytes; got != 0 {
		t.Fatalf("expected DiskCacheUsedBytes=0 after setting quota=0, got %d", got)
	}
	entries, _ := os.ReadDir(segDir)
	if len(entries) != 0 {
		t.Fatalf("expected 0 segment files on disk in RAM-only mode, got %d", len(entries))
	}

	// New segment goes to RAM only and does not recreate disk files.
	store.PutSegment(&media.Segment{
		ChannelID: "cinema-1",
		Filename:  "seg_000005.ts",
		Seq:       5,
		Duration:  2.0,
		Data:      bytes.Repeat([]byte{0x99}, 1024),
	})
	if !store.HasSegment("cinema-1", "seg_000005.ts") {
		t.Fatalf("expected RAM-only segment to be retrievable via HasSegment")
	}
	if _, err := os.Stat(filepath.Join(segDir, "seg_000005.ts")); !os.IsNotExist(err) {
		t.Fatalf("expected no disk file written in RAM-only mode, err=%v", err)
	}
}

func TestStartupCleanupRemovesOrphansPreservesValidAssetsAndVODCache(t *testing.T) {
	dataDir := t.TempDir()

	// Seed a first store instance with a real asset so meta.json is populated.
	s1, err := media.NewStore("origin-boot", "origin", dataDir, 16)
	if err != nil {
		t.Fatalf("initial NewStore failed: %v", err)
	}
	goodAssetPath := filepath.Join(s1.AssetsDir(), "asset-good.mp4")
	if err := os.WriteFile(goodAssetPath, []byte("movie-bytes"), 0o644); err != nil {
		t.Fatal(err)
	}
	s1.AddAsset(&media.Asset{
		ID:           "asset-good",
		Filename:     "asset-good.mp4",
		OriginalName: "good.mp4",
		Size:         11,
		Path:         goodAssetPath,
	})

	// Plant stale crash leftovers across every directory.
	staleSeg := filepath.Join(s1.SegmentsDir("cinema-1"), "seg_000001.ts")
	staleLive := filepath.Join(s1.LiveDir("cinema-1"), "seg_000001.ts")
	abandonedUpload := filepath.Join(s1.AssetsDir(), "asset-broken.mp4.tmp.abcd")
	goodCacheDir := s1.VODCacheDir("asset-good", "copy")
	incompleteCacheDir := s1.VODCacheDir("asset-good", "x264")
	orphanCacheDir := s1.VODCacheDir("asset-deleted", "copy")

	mustWrite := func(path string, content []byte) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, content, 0o644); err != nil {
			t.Fatal(err)
		}
	}

	mustWrite(staleSeg, []byte("stale-seg"))
	mustWrite(staleLive, []byte("stale-live"))
	mustWrite(abandonedUpload, []byte("partial-upload"))
	mustWrite(filepath.Join(goodCacheDir, "vod.m3u8"), []byte("#EXTM3U\n#EXTINF:2.0,\nvod_000000.ts\n#EXT-X-ENDLIST\n"))
	mustWrite(filepath.Join(goodCacheDir, "vod_000000.ts"), []byte("good-slice"))
	mustWrite(filepath.Join(incompleteCacheDir, "vod.m3u8"), []byte("#EXTM3U\n#EXTINF:2.0,\nvod_000000.ts\n"))
	mustWrite(filepath.Join(incompleteCacheDir, "vod_000000.ts"), []byte("half-slice"))
	mustWrite(filepath.Join(orphanCacheDir, "vod.m3u8"), []byte("#EXTM3U\n#EXTINF:2.0,\nvod_000000.ts\n#EXT-X-ENDLIST\n"))

	// Simulate process restart.
	if _, err := media.NewStore("origin-boot", "origin", dataDir, 16); err != nil {
		t.Fatalf("restart NewStore failed: %v", err)
	}

	assertGone := func(path string) {
		t.Helper()
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatalf("expected %s to be cleaned on startup, err=%v", path, err)
		}
	}
	assertExists := func(path string) {
		t.Helper()
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("expected %s to survive startup cleanup: %v", path, err)
		}
	}

	assertGone(staleSeg)
	assertGone(staleLive)
	assertGone(abandonedUpload)
	assertGone(incompleteCacheDir)
	assertGone(orphanCacheDir)
	assertExists(goodAssetPath)
	assertExists(filepath.Join(goodCacheDir, "vod_000000.ts"))
}

func TestCleanupDiskEnforcesVODCacheQuotaAndSweepsStaleFiles(t *testing.T) {
	dataDir := t.TempDir()
	store, err := media.NewStore("origin-gc", "origin", dataDir, 16)
	if err != nil {
		t.Fatalf("NewStore failed: %v", err)
	}
	store.SetLiveWindowSec(30)
	store.SetMaxVODCacheBytes(5000)

	// Register 3 assets and create 3 complete VOD caches of ~4096 bytes each.
	type spec struct {
		id  string
		age time.Duration
	}
	specs := []spec{
		{id: "asset-a", age: 10 * time.Minute}, // oldest, but will be marked active
		{id: "asset-b", age: 8 * time.Minute},  // oldest inactive -> evict
		{id: "asset-c", age: 5 * time.Minute},  // newer inactive -> evict because a+c > 5000
	}
	now := time.Now()
	for _, sp := range specs {
		p := filepath.Join(store.AssetsDir(), sp.id+".mp4")
		if err := os.WriteFile(p, []byte("src"), 0o644); err != nil {
			t.Fatal(err)
		}
		store.AddAsset(&media.Asset{ID: sp.id, Filename: sp.id + ".mp4", OriginalName: sp.id + ".mp4", Size: 3, Path: p})

		cdir := store.VODCacheDir(sp.id, "copy")
		if err := os.MkdirAll(cdir, 0o755); err != nil {
			t.Fatal(err)
		}
		segPath := filepath.Join(cdir, "vod_000000.ts")
		plPath := filepath.Join(cdir, "vod.m3u8")
		if err := os.WriteFile(segPath, bytes.Repeat([]byte{0x47}, 4096), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(plPath, []byte("#EXTM3U\n#EXT-X-ENDLIST\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		ts := now.Add(-sp.age)
		_ = os.Chtimes(segPath, ts, ts)
		_ = os.Chtimes(plPath, ts, ts)
		_ = os.Chtimes(cdir, ts, ts)
	}

	// Plant stale orphan live dir + abandoned upload tmp + old idle channel segment.
	oldLiveDir := store.LiveDir("dead-ch")
	if err := os.MkdirAll(oldLiveDir, 0o755); err != nil {
		t.Fatal(err)
	}
	oldLiveFile := filepath.Join(oldLiveDir, "seg_000000.ts")
	if err := os.WriteFile(oldLiveFile, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	oldTs := now.Add(-15 * time.Minute)
	_ = os.Chtimes(oldLiveFile, oldTs, oldTs)
	_ = os.Chtimes(oldLiveDir, oldTs, oldTs)

	oldTmp := filepath.Join(store.AssetsDir(), "asset-stale.mp4.tmp.9999")
	if err := os.WriteFile(oldTmp, []byte("tmp"), 0o644); err != nil {
		t.Fatal(err)
	}
	_ = os.Chtimes(oldTmp, oldTs, oldTs)

	store.PutSegment(&media.Segment{
		ChannelID: "cinema-1",
		Filename:  "seg_000000.ts",
		Seq:       0,
		Duration:  2.0,
		Data:      bytes.Repeat([]byte{0x11}, 512),
		CreatedAt: now.Add(-15 * time.Minute).UnixMilli(),
	})

	active := map[string]bool{store.VODCacheKey("asset-a", "copy"): true}
	store.CleanupDisk(active)

	if _, err := os.Stat(store.VODCacheDir("asset-a", "copy")); err != nil {
		t.Fatalf("expected active vod-cache asset-a to be preserved: %v", err)
	}
	if _, err := os.Stat(store.VODCacheDir("asset-b", "copy")); !os.IsNotExist(err) {
		t.Fatalf("expected inactive vod-cache asset-b to be evicted, err=%v", err)
	}
	if _, err := os.Stat(store.VODCacheDir("asset-c", "copy")); !os.IsNotExist(err) {
		t.Fatalf("expected inactive vod-cache asset-c to be evicted over quota, err=%v", err)
	}
	if _, err := os.Stat(oldLiveDir); !os.IsNotExist(err) {
		t.Fatalf("expected orphan live dir to be removed, err=%v", err)
	}
	if _, err := os.Stat(oldTmp); !os.IsNotExist(err) {
		t.Fatalf("expected abandoned upload tmp to be removed, err=%v", err)
	}
	if store.HasSegment("cinema-1", "seg_000000.ts") {
		t.Fatalf("expected stale idle channel segment to be purged")
	}
}
