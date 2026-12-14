import { CorrectionStream, correctionFrame } from './attendance-correction.stream';

describe('DingTalk OA Stream events', () => {
  const frame = (data: object, eventType='bpms_task_change') => JSON.stringify({
    type:'EVENT', headers:{eventType,eventId:'event-1',messageId:'message-7',eventCorpId:'ding_fixture',
      eventBornTime:'1796781600000'}, data:JSON.stringify(data),
  });
  const body = {processCode:'PROC-correction',processInstanceId:'instance-1',taskId:7,type:'start'};
  it('does not burn the monthly budget on idle sessions or repeated quick disconnects', async () => {
    jest.useFakeTimers();
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
    const sockets: FakeSocket[] = [];
    class FakeSocket {
      onopen?: () => void;
      onclose?: () => void;
      constructor() { sockets.push(this); }
      close() { this.onclose?.(); }
    }
    const openCorrectionStream = jest.fn().mockResolvedValue({url:'wss://fixture.invalid/',fingerprint:'app'});
    const stream = new CorrectionStream({openCorrectionStream} as never, jest.fn());
    Object.defineProperty(globalThis,'WebSocket',{configurable:true,value:FakeSocket});
    try {
      stream.start();
      await jest.advanceTimersByTimeAsync(0);
      sockets[0].onopen!();
      await jest.advanceTimersByTimeAsync(30 * 60_000);
      expect(openCorrectionStream).toHaveBeenCalledTimes(1);
      sockets[0].close();
      await jest.advanceTimersByTimeAsync(30_000);
      sockets[1].onopen!();
      sockets[1].close();
      await jest.advanceTimersByTimeAsync(59_999);
      expect(openCorrectionStream).toHaveBeenCalledTimes(2);
      stream.stop();
      await jest.advanceTimersByTimeAsync(60_000);
      expect(openCorrectionStream).toHaveBeenCalledTimes(2);
    } finally {
      stream.stop();
      if (previous) Object.defineProperty(globalThis,'WebSocket',previous);
      else Reflect.deleteProperty(globalThis,'WebSocket');
      jest.useRealTimers();
    }
  });
  it('acknowledges only after admission; a failed commit requests redelivery', () => {
    const accept = jest.fn();
    const result = correctionFrame(frame(body),'app-fingerprint',accept);
    expect(accept).toHaveBeenCalledWith({id:'event-1', instance:'instance-1',taskId:'7',corpId:'ding_fixture',
      fingerprint:'app-fingerprint',born:1796781600000,processCode:'PROC-correction',change:'start'});
    expect(result?.reply).toMatchObject({code:200,headers:{messageId:'message-7'},data:'{"status":"SUCCESS"}'});
    const failed = correctionFrame(frame(body,'bpms_instance_change'),'app', () => {throw Error('failed');});
    expect(failed?.reply.data).toBe('{"status":"LATER"}');
  });
  it('does not admit malformed, cross-organization or other business events',()=>{
    const accept=jest.fn();
    for(const payload of [frame({...body,corpId:'ding_other'}),frame({...body,CorpId:'ding_other'}),
      frame({...body,EventType:'other_business'}),frame({...body,processInstanceId:''}),frame(body,'unknown')])
      correctionFrame(payload,'app',accept);
    const ping = correctionFrame(JSON.stringify({type:'SYSTEM',headers:{messageId:'m',topic:'ping'},data:'pong'}),'app',accept);
    expect(ping?.reply.data).toBe('pong');
    expect(accept).not.toHaveBeenCalled();
  });
  it('accepts the OA payload spelling when the envelope omits the corporate id', () => {
    const accept = jest.fn();
    const event = JSON.parse(frame({...body, CorpId:'ding_fixture', EventType:'bpms_task_change'}));
    delete event.headers.eventCorpId;
    correctionFrame(JSON.stringify(event),'app',accept);
    expect(accept).toHaveBeenCalledWith(expect.objectContaining({corpId:'ding_fixture',instance:body.processInstanceId}));
  });
});
