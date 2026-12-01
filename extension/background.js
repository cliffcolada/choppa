// Service worker: owns recording state and brokers between popup and offscreen doc.

const SERVER = 'http://127.0.0.1:8765';

// We open the side panel ourselves from the icon click instead of letting
// Chrome do it (openPanelOnActionClick): Chrome's version swallows the click,
// so the extension is never "invoked" on the tab and tab capture is refused.
// A real action click grants activeTab for that tab, which tabCapture needs.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});

chrome.action.onClicked.addListener((tab) => {
  // Must run straight away, inside the click's user gesture.
  chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  onIconClick(tab);
});

// If the panel is waiting for permission ("armed"), the icon click starts
// recording this tab right away.
async function onIconClick(tab) {
  const state = await getState();
  if (state.status !== 'armed') return;
  try {
    await startRecording({ tabId: tab.id, title: tab.title || state.title, model: state.model });
  } catch (e) {
    await setState({ status: 'error', error: `Couldn't record this tab: ${e.message}` });
  }
}

const DEFAULT_STATE = {
  status: 'idle', // idle | armed | recording | uploading | processing | done | error
  source: null, // 'youtube' | 'recording'
  tabId: null,
  title: '',
  startedAt: null,
  duration: 0,
  model: 'htdemucs',
  jobId: null,
  jobStatus: null,
  progress: 0,
  stems: [],
  analysis: null, // { bpm, key, key_short, camelot, alternative, ... }
  bpmMul: 1, // user's ½× / 2× correction
  error: null,
};

async function getState() {
  const { state } = await chrome.storage.session.get('state');
  return { ...DEFAULT_STATE, ...(state || {}) };
}

async function setState(patch) {
  const state = { ...(await getState()), ...patch };
  await chrome.storage.session.set({ state });
  return state;
}

async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument()) return;
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['USER_MEDIA'],
    justification: 'Record tab audio so it can be split into stems',
  });
}

function toOffscreen(msg) {
  return chrome.runtime.sendMessage({ target: 'offscreen', ...msg });
}

async function startRecording({ tabId, title, model }) {
  const current = await getState();
  if (current.status === 'recording') throw new Error('Already recording');

  await ensureOffscreen();
  const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  const res = await toOffscreen({ type: 'start', streamId });
  if (!res?.ok) throw new Error(res?.error || 'Could not start capture');

  chrome.action.setBadgeText({ text: '' });
  return setState({
    ...DEFAULT_STATE,
    status: 'recording',
    source: 'recording',
    tabId,
    title,
    model,
    startedAt: Date.now(),
  });
}

// Fetch the audio straight from YouTube on the server – no real-time recording.
async function grabFromYouTube({ url, title, model, start, end }) {
  const current = await getState();
  if (['recording', 'uploading', 'processing'].includes(current.status)) {
    throw new Error('Already busy – finish or cancel the current sample first');
  }
  let res;
  try {
    res = await fetch(`${SERVER}/separate_url`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, model, start, end }),
    });
  } catch {
    throw new Error('Could not reach the separation server. Is it running (server/run.sh)?');
  }
  if (!res.ok) throw new Error(`Server error ${res.status}: ${await res.text()}`);
  const job = await res.json();
  chrome.action.setBadgeText({ text: '' });
  const next = await setState({
    ...DEFAULT_STATE,
    status: 'processing',
    source: 'youtube',
    title,
    model,
    jobId: job.id,
    jobStatus: job.status,
  });
  pollJob(job.id);
  return next;
}

async function stopRecording() {
  const state = await getState();
  if (state.status !== 'recording') throw new Error('Not recording');
  await setState({ status: 'uploading' });

  const res = await toOffscreen({ type: 'stop', server: SERVER, model: state.model, title: state.title });
  if (!res?.ok) {
    return setState({ status: 'error', error: res?.error || 'Upload failed' });
  }
  const next = await setState({ status: 'processing', jobId: res.jobId, duration: res.duration });
  pollJob(res.jobId);
  return next;
}

async function cancelRecording() {
  const state = await getState();
  if (state.jobId && state.status === 'processing') {
    fetch(`${SERVER}/jobs/${state.jobId}`, { method: 'DELETE' }).catch(() => {});
  }
  if (await chrome.offscreen.hasDocument()) {
    await toOffscreen({ type: 'cancel' }).catch(() => {});
  }
  return setState({ ...DEFAULT_STATE });
}

// Poll the server until the job finishes. Runs in the worker so it keeps going
// after the popup closes (the popup also refreshes state when reopened).
async function pollJob(jobId) {
  let failures = 0;
  for (;;) {
    await new Promise((r) => setTimeout(r, 1000));
    const state = await getState();
    if (state.jobId !== jobId) return; // reset / superseded
    try {
      const r = await fetch(`${SERVER}/jobs/${jobId}`);
      if (!r.ok) throw new Error(`Server returned ${r.status}`);
      const job = await r.json();
      if (job.status === 'done') {
        await setState({ status: 'done', stems: job.stems, duration: job.duration, analysis: job.analysis || null });
        chrome.action.setBadgeText({ text: '✓' });
        chrome.action.setBadgeBackgroundColor({ color: '#d4f25a' });
        chrome.action.setBadgeTextColor?.({ color: '#0e0e0f' });
        return;
      }
      if (job.status === 'error') {
        await setState({ status: 'error', error: job.error });
        return;
      }
      await setState({
        jobStatus: job.status,
        jobAhead: job.ahead || 0,
        progress: job.progress || 0,
        duration: job.duration || state.duration,
      });
      failures = 0;
    } catch (e) {
      // Ride out short outages (e.g. a server restart – unfinished jobs resume).
      if (++failures < 30) continue;
      await setState({ status: 'error', error: `Lost contact with server: ${e.message}` });
      return;
    }
  }
}

function sanitize(name) {
  return (name || 'sample')
    .replace(/ - YouTube$/, '')
    .replace(/[\\/:*?"<>|]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80) || 'sample';
}

async function downloadStem(stem, loop) {
  const state = await getState();
  if (!state.jobId) throw new Error('Nothing to download');
  const folder = sanitize(state.title);
  const a = state.analysis;
  const tags = [];
  if (a?.bpm) tags.push(`${+(a.bpm * (state.bpmMul || 1)).toFixed(1)}bpm`);
  if (a?.key_short) tags.push(a.key_short);
  if (loop) tags.push(`${loop.bars} bar${loop.bars > 1 ? 's' : ''}`);
  const suffix = tags.length ? ` - ${tags.join(' ')}` : '';
  const range = loop ? `?start=${loop.start}&end=${loop.end}` : '';
  await chrome.downloads.download({
    url: `${SERVER}/jobs/${state.jobId}/${stem}.wav${range}`,
    filename: `Choppa/${folder}/${folder} - ${stem}${suffix}.wav`,
    saveAs: false,
  });
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.target !== 'background') return;
  const handlers = {
    getState: () => getState(),
    start: () => startRecording(msg),
    arm: () => setState({ ...DEFAULT_STATE, status: 'armed', tabId: msg.tabId, title: msg.title, model: msg.model }),
    grab: () => grabFromYouTube(msg),
    stop: () => stopRecording(),
    cancel: () => cancelRecording(),
    download: () => downloadStem(msg.stem, msg.loop),
    setBpmMul: () => setState({ bpmMul: msg.mul }),
    patchAnalysis: async () => {
      const s = await getState();
      return s.analysis ? setState({ analysis: { ...s.analysis, ...msg.patch } }) : s;
    },
    recheck: async () => {
      const s = await getState();
      if (!s.jobId) return s;
      const next = await setState({ status: 'processing', error: null });
      pollJob(s.jobId);
      return next;
    },
    reset: async () => {
      chrome.action.setBadgeText({ text: '' });
      // Don't leave an unfinished split running on the server.
      const s = await getState();
      if (s.jobId && ['uploading', 'processing'].includes(s.status)) {
        fetch(`${SERVER}/jobs/${s.jobId}`, { method: 'DELETE' }).catch(() => {});
      }
      return setState({ ...DEFAULT_STATE });
    },
  };
  const fn = handlers[msg.type];
  if (!fn) return;
  Promise.resolve()
    .then(fn)
    .then((result) => sendResponse({ ok: true, result }))
    .catch((e) => sendResponse({ ok: false, error: e.message }));
  return true;
});

// Captured tab closed mid-recording → drop the recording.
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const state = await getState();
  if (state.status === 'recording' && state.tabId === tabId) cancelRecording();
});

// Resume polling if the worker was restarted mid-job.
getState().then((s) => {
  if (s.status === 'processing' && s.jobId) pollJob(s.jobId);
});
