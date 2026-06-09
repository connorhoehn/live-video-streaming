// wcli — minimal WHIP publisher / WHEP subscriber for validating IVS-style endpoints.
//
//	wcli publish   --url URL --stream-key KEY --file VP8_IVF
//	wcli subscribe --url URL [--duration 10s]
//
// publish:   reads a VP8 .ivf file, opens a peer connection via WHIP, sends RTP video.
// subscribe: opens a peer connection via WHEP, reports total RTP bytes per kind after duration.
package main

import (
	"bytes"
	"context"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"sync/atomic"
	"time"

	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
	"github.com/pion/webrtc/v4/pkg/media/ivfreader"
)

func main() {
	if len(os.Args) < 2 {
		usage()
	}
	switch os.Args[1] {
	case "publish":
		publish(os.Args[2:])
	case "subscribe":
		subscribe(os.Args[2:])
	default:
		usage()
	}
}

func usage() {
	fmt.Fprintln(os.Stderr, "usage: wcli {publish|subscribe} [flags]")
	os.Exit(2)
}

func must(err error, ctx string) {
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s: %v\n", ctx, err)
		os.Exit(1)
	}
}

func httpExchangeSDP(url, bearer, offer string) (string, error) {
	req, err := http.NewRequest("POST", url, bytes.NewBufferString(offer))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/sdp")
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode/100 != 2 {
		return "", fmt.Errorf("http %d: %s", resp.StatusCode, string(body))
	}
	return string(body), nil
}

func publish(args []string) {
	fs := flag.NewFlagSet("publish", flag.ExitOnError)
	url := fs.String("url", "", "WHIP endpoint URL")
	key := fs.String("stream-key", "", "Bearer stream key")
	file := fs.String("file", "", "VP8 .ivf file to send")
	fs.Parse(args)
	if *url == "" || *file == "" {
		fmt.Fprintln(os.Stderr, "publish: --url and --file required")
		os.Exit(2)
	}

	mediaEngine := &webrtc.MediaEngine{}
	must(mediaEngine.RegisterDefaultCodecs(), "register codecs")
	api := webrtc.NewAPI(webrtc.WithMediaEngine(mediaEngine))

	pc, err := api.NewPeerConnection(webrtc.Configuration{})
	must(err, "new peer connection")

	track, err := webrtc.NewTrackLocalStaticSample(
		webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeVP8},
		"video", "wcli-video",
	)
	must(err, "new track")
	rtpSender, err := pc.AddTrack(track)
	must(err, "add track")
	go func() {
		buf := make([]byte, 1500)
		for {
			if _, _, e := rtpSender.Read(buf); e != nil {
				return
			}
		}
	}()

	pc.OnICEConnectionStateChange(func(s webrtc.ICEConnectionState) {
		fmt.Fprintln(os.Stderr, "ice:", s.String())
	})

	offer, err := pc.CreateOffer(nil)
	must(err, "create offer")
	gatherDone := webrtc.GatheringCompletePromise(pc)
	must(pc.SetLocalDescription(offer), "set local desc")
	<-gatherDone

	answerSDP, err := httpExchangeSDP(*url, *key, pc.LocalDescription().SDP)
	must(err, "WHIP POST")

	must(pc.SetRemoteDescription(webrtc.SessionDescription{
		Type: webrtc.SDPTypeAnswer, SDP: answerSDP,
	}), "set remote desc")

	// Open IVF and stream frames at sample rate.
	f, err := os.Open(*file)
	must(err, "open ivf")
	defer f.Close()
	ivf, hdr, err := ivfreader.NewWith(f)
	must(err, "ivf reader")
	frameDur := time.Millisecond * time.Duration(float32(hdr.TimebaseNumerator)/float32(hdr.TimebaseDenominator)*1000)
	if frameDur <= 0 {
		frameDur = 33 * time.Millisecond
	}

	fmt.Fprintf(os.Stderr, "publish: sending %dx%d, frame=%v\n", hdr.Width, hdr.Height, frameDur)
	ticker := time.NewTicker(frameDur)
	defer ticker.Stop()
	var sent int64
	for range ticker.C {
		frame, _, err := ivf.ParseNextFrame()
		if err == io.EOF {
			fmt.Fprintf(os.Stderr, "publish: EOF after %d frames\n", sent)
			return
		}
		must(err, "ivf parse")
		must(track.WriteSample(media.Sample{Data: frame, Duration: frameDur}), "write sample")
		sent++
		if sent%30 == 0 {
			fmt.Fprintf(os.Stderr, "publish: %d frames sent\n", sent)
		}
	}
}

func subscribe(args []string) {
	fs := flag.NewFlagSet("subscribe", flag.ExitOnError)
	url := fs.String("url", "", "WHEP endpoint URL")
	dur := fs.Duration("duration", 10*time.Second, "how long to receive")
	kinds := fs.String("kinds", "video,audio", "comma-separated transceiver kinds to add (video, audio, or both). Use 'video' alone when subscribing to a video-only producer — including an audio transceiver against a producer with no audio source causes the SFU to answer with an empty audio m-line which Pion rejects with `set remote desc: payload type not found`.")
	fs.Parse(args)
	if *url == "" {
		fmt.Fprintln(os.Stderr, "subscribe: --url required")
		os.Exit(2)
	}

	mediaEngine := &webrtc.MediaEngine{}
	must(mediaEngine.RegisterDefaultCodecs(), "register codecs")
	api := webrtc.NewAPI(webrtc.WithMediaEngine(mediaEngine))

	pc, err := api.NewPeerConnection(webrtc.Configuration{})
	must(err, "new peer connection")

	wantVideo, wantAudio := false, false
	for _, k := range []string{"video", "audio"} {
		if bytes.Contains([]byte(","+*kinds+","), []byte(","+k+",")) {
			if k == "video" {
				wantVideo = true
			} else {
				wantAudio = true
			}
		}
	}
	if !wantVideo && !wantAudio {
		fmt.Fprintln(os.Stderr, "subscribe: --kinds must include at least one of video,audio")
		os.Exit(2)
	}
	if wantVideo {
		_, err = pc.AddTransceiverFromKind(webrtc.RTPCodecTypeVideo, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly})
		must(err, "add video transceiver")
	}
	if wantAudio {
		_, err = pc.AddTransceiverFromKind(webrtc.RTPCodecTypeAudio, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly})
		must(err, "add audio transceiver")
	}

	var bytesByKind = map[string]*int64{
		"audio": new(int64),
		"video": new(int64),
	}
	var packetsByKind = map[string]*int64{
		"audio": new(int64),
		"video": new(int64),
	}

	pc.OnTrack(func(t *webrtc.TrackRemote, r *webrtc.RTPReceiver) {
		kind := t.Kind().String()
		fmt.Fprintf(os.Stderr, "subscribe: track in (kind=%s codec=%s ssrc=%d)\n", kind, t.Codec().MimeType, t.SSRC())
		buf := make([]byte, 1500)
		for {
			n, _, err := t.Read(buf)
			if err != nil {
				return
			}
			atomic.AddInt64(bytesByKind[kind], int64(n))
			atomic.AddInt64(packetsByKind[kind], 1)
		}
	})
	pc.OnICEConnectionStateChange(func(s webrtc.ICEConnectionState) {
		fmt.Fprintln(os.Stderr, "ice:", s.String())
	})

	offer, err := pc.CreateOffer(nil)
	must(err, "create offer")
	gatherDone := webrtc.GatheringCompletePromise(pc)
	must(pc.SetLocalDescription(offer), "set local desc")
	<-gatherDone

	answerSDP, err := httpExchangeSDP(*url, "", pc.LocalDescription().SDP)
	must(err, "WHEP POST")
	must(pc.SetRemoteDescription(webrtc.SessionDescription{
		Type: webrtc.SDPTypeAnswer, SDP: answerSDP,
	}), "set remote desc")

	ctx, cancel := context.WithTimeout(context.Background(), *dur)
	defer cancel()
	<-ctx.Done()

	for k, p := range packetsByKind {
		fmt.Printf("subscribe: kind=%s packets=%d bytes=%d\n", k, atomic.LoadInt64(p), atomic.LoadInt64(bytesByKind[k]))
	}
}
