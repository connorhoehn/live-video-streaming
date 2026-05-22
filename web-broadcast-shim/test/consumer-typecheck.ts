// Type-only test: validates the .d.ts surface against real consumer patterns
// from VNL useHangout and ui-components useHangoutEmbed.
// This file is not shipped at runtime; it's compiled by tsc --noEmit.

import IVSBroadcastClient, {
  Stage,
  LocalStageStream,
  StageEvents,
  StageStrategy,
  SubscribeType,
  STANDARD_LANDSCAPE,
} from '../src/index.js';

declare const track: MediaStreamTrack;
const lss: LocalStageStream = new LocalStageStream(track);
const _kind: string = lss.mediaStreamTrack.kind;
lss.setMuted(true);

const strategy: StageStrategy = {
  stageStreamsToPublish: (): LocalStageStream[] => [lss],
  shouldPublishParticipant: () => true,
  shouldSubscribeToParticipant: () => SubscribeType.AUDIO_VIDEO,
};

const stage = new Stage('token', strategy);
stage.on(StageEvents.STAGE_PARTICIPANT_JOINED, (_p: any) => {});
stage.on(StageEvents.STAGE_PARTICIPANT_LEFT, (_p: any) => {});
stage.on(StageEvents.STAGE_PARTICIPANT_STREAMS_ADDED, (_p: any, _s: any[]) => {});
async function _exercise() {
  await stage.join();
  stage.refreshStrategy();
  await stage.leave();
}

const client = IVSBroadcastClient.create({
  streamConfig: STANDARD_LANDSCAPE,
  ingestEndpoint: 'rtmps://x',
});
client.startBroadcast('streamKey');
void _exercise;
void client;
