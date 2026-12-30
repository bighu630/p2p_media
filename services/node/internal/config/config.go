package config

import (
	"crypto/rand"
	"encoding/hex"
	"flag"
	"os"
	"strconv"
	"strings"
)

// Build metadata injected via -ldflags at compile time.
var (
	Version   = "dev"
	Commit    = "unknown"
	BuildTime = "unknown"
)

type Config struct {
	ShowVersion      bool
	NodeID           string
	Role             string // origin | edge | hybrid
	Region           string
	ListenAddr       string
	PublicURL        string
	P2PURL           string
	BootstrapPeers   []string
	SignalingURL     string
	AdminToken       string
	P2PSecret        string
	DataDir          string
	FFmpegBin        string
	MaxCacheMB       int
	MaxDiskCacheMB   int
	MaxVODCacheMB    int
	LiveDVRSec       int
	PrefetchSegments bool
	DemandPrefetch   bool
	RTMPPort         int
	SRTPort          int
	// IngestPublicHost is the host:port hostname clients should push RTMP/SRT to.
	// Empty when this node has no publicly reachable ingest ports.
	IngestPublicHost string
}

func Load() *Config {
	cfg := &Config{}

	defaultID := envOr("NODE_ID", "")
	if defaultID == "" {
		defaultID = "node-" + randomHex(4)
	}

	defaultListen := envOr("LISTEN_ADDR", ":8080")
	defaultPublic := envOr("PUBLIC_URL", "http://localhost"+normalizePort(defaultListen))

	flag.BoolVar(&cfg.ShowVersion, "version", false, "Print build version and exit")
	flag.StringVar(&cfg.NodeID, "node-id", defaultID, "Unique backend node ID")
	flag.StringVar(&cfg.Role, "role", envOr("NODE_ROLE", "hybrid"), "Node role: origin, edge, or hybrid")
	flag.StringVar(&cfg.Region, "region", envOr("REGION", "local"), "Node region label")
	flag.StringVar(&cfg.ListenAddr, "listen", defaultListen, "HTTP listen address")
	flag.StringVar(&cfg.PublicURL, "public-url", defaultPublic, "Public HTTP URL reachable by browsers")
	flag.StringVar(&cfg.P2PURL, "p2p-url", envOr("P2P_URL", ""), "Internal/public HTTP URL reachable by peer nodes (defaults to public-url)")
	peersCSV := flag.String("bootstrap-peers", envOr("BOOTSTRAP_PEERS", ""), "Comma-separated bootstrap peer P2P URLs")
	flag.StringVar(&cfg.SignalingURL, "signaling-url", envOr("SIGNALING_URL", ""), "Cloudflare Worker signaling/registry URL")
	flag.StringVar(&cfg.AdminToken, "admin-token", envOr("ADMIN_TOKEN", "dev-admin-token"), "Bearer token for admin API & registry auth")
	flag.StringVar(&cfg.P2PSecret, "p2p-secret", envOr("P2P_SHARED_SECRET", ""), "Shared secret for backend P2P mesh auth")
	flag.StringVar(&cfg.DataDir, "data-dir", envOr("DATA_DIR", "./data"), "Directory for uploaded assets and live workdirs")
	flag.StringVar(&cfg.FFmpegBin, "ffmpeg", envOr("FFMPEG_BIN", "ffmpeg"), "Path to ffmpeg binary")
	flag.IntVar(&cfg.MaxCacheMB, "max-cache-mb", envInt("MAX_CACHE_MB", 256), "Max in-memory HLS segment cache size in MB")
	flag.IntVar(&cfg.MaxDiskCacheMB, "max-disk-cache-mb", envInt("MAX_DISK_CACHE_MB", -1), "Max on-disk HLS segment cache size in MB (-1 = auto: 256 edge / 512 origin, 0 = RAM-only)")
	flag.IntVar(&cfg.MaxVODCacheMB, "max-vod-cache-mb", envInt("MAX_VOD_CACHE_MB", 1024), "Max on-disk inactive VOD slice cache size in MB (0 = evict idle VOD caches immediately)")
	flag.IntVar(&cfg.LiveDVRSec, "live-dvr-sec", envInt("LIVE_DVR_SEC", 300), "Live stream DVR retention window in seconds (min 30)")
	flag.BoolVar(&cfg.PrefetchSegments, "prefetch", envBool("PREFETCH_SEGMENTS", true), "Automatically prefetch announced live segments from P2P peers")
	flag.BoolVar(&cfg.DemandPrefetch, "demand-prefetch", envBool("DEMAND_PREFETCH", true), "Only prefetch live segments when this node has active viewers (saves idle P2P bandwidth)")
	flag.IntVar(&cfg.RTMPPort, "rtmp-port", envInt("RTMP_PORT", 1935), "RTMP ingest listen port")
	flag.IntVar(&cfg.SRTPort, "srt-port", envInt("SRT_PORT", 9000), "SRT ingest listen port")
	flag.StringVar(&cfg.IngestPublicHost, "ingest-public-host", envOr("INGEST_PUBLIC_HOST", ""), "Public host clients push RTMP/SRT to (empty = not publicly reachable)")
	flag.Parse()

	cfg.PublicURL = strings.TrimRight(cfg.PublicURL, "/")
	if cfg.P2PURL == "" {
		cfg.P2PURL = cfg.PublicURL
	} else {
		cfg.P2PURL = strings.TrimRight(cfg.P2PURL, "/")
	}
	cfg.SignalingURL = strings.TrimRight(cfg.SignalingURL, "/")

	if cfg.P2PSecret == "" {
		cfg.P2PSecret = cfg.AdminToken
	}

	if cfg.MaxDiskCacheMB < 0 {
		if cfg.Role == "edge" {
			cfg.MaxDiskCacheMB = 256
		} else {
			cfg.MaxDiskCacheMB = 512
		}
	}
	if cfg.MaxVODCacheMB < 0 {
		cfg.MaxVODCacheMB = 1024
	}
	if cfg.LiveDVRSec < 30 {
		cfg.LiveDVRSec = 30
	}

	if *peersCSV != "" {
		for _, p := range strings.Split(*peersCSV, ",") {
			p = strings.TrimRight(strings.TrimSpace(p), "/")
			if p != "" && p != cfg.P2PURL {
				cfg.BootstrapPeers = append(cfg.BootstrapPeers, p)
			}
		}
	}

	return cfg
}

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func envInt(key string, fallback int) int {
	if v := os.Getenv(key); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			return n
		}
	}
	return fallback
}

func envBool(key string, fallback bool) bool {
	if v := os.Getenv(key); v != "" {
		if b, err := strconv.ParseBool(v); err == nil {
			return b
		}
	}
	return fallback
}

func normalizePort(addr string) string {
	if strings.HasPrefix(addr, ":") {
		return addr
	}
	if idx := strings.LastIndex(addr, ":"); idx >= 0 {
		return addr[idx:]
	}
	return ":8080"
}

func randomHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}
