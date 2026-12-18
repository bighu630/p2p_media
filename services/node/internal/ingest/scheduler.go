package ingest

import (
	"context"
	"fmt"
	"log"
	"sync"
	"time"

	"github.com/p2p-media/node/internal/media"
	"github.com/p2p-media/node/internal/p2p"
)

const missedGraceWindow = 15 * time.Minute

type Scheduler struct {
	store  *media.Store
	ingest *Manager
	mesh   *p2p.Mesh

	mu      sync.Mutex
	running map[string]bool
}

func NewScheduler(store *media.Store, ing *Manager, mesh *p2p.Mesh) *Scheduler {
	return &Scheduler{
		store:   store,
		ingest:  ing,
		mesh:    mesh,
		running: make(map[string]bool),
	}
}

func (s *Scheduler) Start(ctx context.Context) {
	go func() {
		// Check immediately on startup (handles schedules that became due during a brief restart)
		s.tick()
		ticker := time.NewTicker(1 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				s.tick()
			}
		}
	}()
}

// Tick runs a single scheduler evaluation pass (exported for unit tests).
func (s *Scheduler) Tick() {
	s.tick()
}

func (s *Scheduler) tick() {
	nowMs := time.Now().UnixMilli()
	due := s.store.ListDueSchedules(nowMs)
	if len(due) == 0 {
		return
	}

	for _, sc := range due {
		s.mu.Lock()
		if s.running[sc.ID] {
			s.mu.Unlock()
			continue
		}
		s.running[sc.ID] = true
		s.mu.Unlock()

		go s.execute(sc, nowMs)
	}
}

func (s *Scheduler) execute(sc *media.Schedule, nowMs int64) {
	defer func() {
		s.mu.Lock()
		delete(s.running, sc.ID)
		s.mu.Unlock()
	}()

	// Avoid hijacking the room if a schedule is very stale (e.g. node was down for hours)
	if nowMs-sc.StartAt > missedGraceWindow.Milliseconds() {
		log.Printf("[scheduler] schedule %s (%s) expired while node was offline", sc.ID, sc.ChannelID)
		_, ch := s.store.UpdateScheduleResult(sc.ID, media.ScheduleFailed, "node was offline past scheduled start time")
		if ch != nil {
			s.mesh.AnnounceChannel(ch)
		}
		return
	}

	var err error
	switch sc.SourceType {
	case media.SourceVODLive:
		_, err = s.ingest.StartVODLive(sc.ChannelID, VODLiveOptions{
			AssetID:   sc.AssetID,
			Loop:      sc.Loop,
			Transcode: sc.Transcode,
		})
	case media.SourceRTMP:
		_, err = s.ingest.StartRTMPListen(sc.ChannelID, LiveListenOptions{
			Port:      sc.Port,
			Transcode: sc.Transcode,
		})
	case media.SourceSRT:
		_, err = s.ingest.StartSRTListen(sc.ChannelID, LiveListenOptions{
			Port:      sc.Port,
			Transcode: sc.Transcode,
		})
	default:
		err = fmt.Errorf("unsupported scheduled sourceType %q", sc.SourceType)
	}

	if err != nil {
		log.Printf("[scheduler] schedule %s failed for channel %s: %v", sc.ID, sc.ChannelID, err)
		_, ch := s.store.UpdateScheduleResult(sc.ID, media.ScheduleFailed, err.Error())
		if ch != nil {
			s.mesh.AnnounceChannel(ch)
		}
		return
	}

	log.Printf("[scheduler] triggered schedule %s (%s -> %s)", sc.ID, sc.ChannelID, sc.SourceType)
	_, ch := s.store.UpdateScheduleResult(sc.ID, media.ScheduleTriggered, "")
	if ch != nil {
		s.mesh.AnnounceChannel(ch)
	}
}
