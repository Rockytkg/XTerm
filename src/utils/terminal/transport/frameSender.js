// 每个会话只允许一批 IPC 在途。后端等待写入额度时，其他会话仍能继续收发。
const MAX_PENDING = 32 * 1024 * 1024;
const BATCH_SIZE = 256 * 1024;

// Base64 按四字符对齐。文本边界若遇代理对或 Telnet CR LF / CR NUL 则多取一位。
const CHUNK = 128 * 1024;

export function inputSequenceCount(length) {
  return Math.max(1, Math.ceil(length / CHUNK));
}

async function dispatchLarge(dispatch, frame) {
  const key = frame.dataBase64 == null ? "data" : "dataBase64";
  const data = frame[key];
  let start = 0;
  let sequence = frame.inputSequence;
  while (start < data.length) {
    let end = Math.min(start + CHUNK, data.length);
    if (key === "data" && end < data.length) {
      const last = data.charCodeAt(end - 1);
      if (
        (last >= 0xd800 && last <= 0xdbff) ||
        (last === 13 && (data[end] === "\n" || data[end] === "\0"))
      )
        end++;
    }
    await dispatch([{ ...frame, [key]: data.slice(start, end), inputSequence: sequence }]);
    if (sequence != null) sequence++;
    start = end;
  }
}

export function createFrameSender(dispatch) {
  const sessions = new Map();

  function send(frame) {
    const id = frame.sessionId;
    const length = frame.dataBase64?.length ?? frame.data?.length ?? 0;
    const large = length > CHUNK;
    const cost = Math.max(512, length * (frame.dataBase64 == null ? 2 : 1));
    const session = sessions.get(id) ?? { pending: 0, streaming: false, tail: null };
    // 允许一个超大粘贴直接从原始字符串逐片读取，保留普通按键的排队额度。
    const stream = large && !session.streaming;
    const charge = stream ? BATCH_SIZE : cost;
    if (session.pending + charge > MAX_PENDING) {
      return Promise.reject(new Error("Terminal input buffer is full"));
    }
    session.pending += charge;
    if (stream) session.streaming = true;
    const last = session.tail;
    if (!large && last?.frames && last.frames.length < 64 && last.cost + cost <= BATCH_SIZE) {
      last.frames.push(frame);
      last.cost += cost;
      return last.done;
    }

    const batch = { frames: large ? null : [frame], cost: charge };
    const run = async () => {
      const frames = batch.frames;
      batch.frames = null;
      try {
        if (large) await dispatchLarge(dispatch, frame);
        else await dispatch(frames);
      } catch (error) {
        // 同一条队列中的后缀可能包含回车。前缀失败后整条链失效，新输入另起队列。
        sessions.delete(id);
        throw error;
      } finally {
        if (stream) session.streaming = false;
        session.pending -= batch.cost;
        if (session.tail === batch) sessions.delete(id);
      }
    };
    batch.done = (last?.done ?? Promise.resolve()).then(run);
    session.tail = batch;
    sessions.set(id, session);
    return batch.done;
  }

  return { send, drain: (id) => sessions.get(id)?.tail.done };
}
