const express = require('express');
const cors = require('cors');
const twilio = require('twilio');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: false }));

const calls = {};

// ── POST /call ─────────────────────────────────────────────────────────────
app.post('/call', async (req, res) => {
  const { accountSid, authToken, fromNumber, toNumber, agentNumber, leadIndex, voicemailDrop } = req.body;
  if (!accountSid || !authToken || !fromNumber || !toNumber || !agentNumber)
    return res.status(400).json({ error: 'Missing required fields' });

  try {
    const client = twilio(accountSid, authToken);
    const baseUrl = process.env.BASE_URL || `${req.protocol}://${req.get('host')}`;

    const call = await client.calls.create({
      to: toNumber,
      from: fromNumber,
      url: `${baseUrl}/twiml/answer?agentNumber=${encodeURIComponent(agentNumber)}&fromNumber=${encodeURIComponent(fromNumber)}`,
      statusCallback: `${baseUrl}/status`,
      statusCallbackEvent: ['initiated', 'ringing', 'answered', 'completed'],
      statusCallbackMethod: 'POST',
      machineDetection: 'Enable',
      machineDetectionTimeout: 6,
      asyncAmd: true,
      asyncAmdStatusCallback: `${baseUrl}/amd`,
      asyncAmdStatusCallbackMethod: 'POST',
    });

    calls[call.sid] = {
      status: 'initiated',
      answeredBy: null,
      agentNumber,
      leadIndex,
      accountSid,
      authToken,
      fromNumber,
      voicemailDrop: voicemailDrop || null,
    };

    res.json({ callSid: call.sid });
  } catch (err) {
    console.error('Call error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /call-status/:sid ──────────────────────────────────────────────────
app.get('/call-status/:sid', (req, res) => {
  const call = calls[req.params.sid];
  if (!call) return res.status(404).json({ error: 'Not found' });
  res.json(call);
});

// ── POST /hangup ───────────────────────────────────────────────────────────
app.post('/hangup', async (req, res) => {
  const { callSid, accountSid, authToken } = req.body;
  try {
    const client = twilio(accountSid, authToken);
    await client.calls(callSid).update({ status: 'completed' });
    if (calls[callSid]) calls[callSid].status = 'completed';
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /status — Twilio status webhook ──────────────────────────────────
app.post('/status', (req, res) => {
  const { CallSid, CallStatus } = req.body;
  if (calls[CallSid]) {
    if (CallStatus !== 'in-progress') calls[CallSid].status = CallStatus;
    console.log(`[STATUS] ${CallSid} → ${CallStatus}`);
  }
  res.sendStatus(200);
});

// ── POST /amd — Answering Machine Detection webhook ───────────────────────
app.post('/amd', async (req, res) => {
  const { CallSid, AnsweredBy } = req.body;
  console.log(`[AMD] ${CallSid} → ${AnsweredBy}`);

  if (!calls[CallSid]) return res.sendStatus(200);
  calls[CallSid].answeredBy = AnsweredBy;

  const isHuman   = AnsweredBy === 'human';
  const isMachine = ['machine_start','machine_end_beep','machine_end_silence','machine_end_other','fax'].includes(AnsweredBy);

  if (isMachine) {
    const { accountSid, authToken, voicemailDrop } = calls[CallSid];
    const client = twilio(accountSid, authToken);
    const baseUrl = process.env.BASE_URL || 'http://localhost:8080';

    if (voicemailDrop) {
      // Play pre-recorded voicemail then hang up
      try {
        await client.calls(CallSid).update({
          url: `${baseUrl}/twiml/voicemail-drop?msg=${encodeURIComponent(voicemailDrop)}`,
          method: 'POST',
        });
        calls[CallSid].status = 'voicemail';
        console.log(`[AMD] Playing voicemail drop for ${CallSid}`);
      } catch(e) { console.error('VM drop error:', e.message); }
    } else {
      // Just hang up
      try {
        await client.calls(CallSid).update({ status: 'completed' });
        calls[CallSid].status = 'voicemail';
        console.log(`[AMD] Voicemail - hung up ${CallSid}`);
      } catch(e) { console.error('Hangup error:', e.message); }
    }
  }

  if (isHuman) {
    calls[CallSid].status = 'answered';
    try {
      const { accountSid, authToken, agentNumber, fromNumber } = calls[CallSid];
      const client = twilio(accountSid, authToken);
      const baseUrl = process.env.BASE_URL || 'http://localhost:8080';
      await client.calls(CallSid).update({
        url: `${baseUrl}/twiml/bridge?agentNumber=${encodeURIComponent(agentNumber)}&fromNumber=${encodeURIComponent(fromNumber)}`,
        method: 'POST',
      });
      console.log(`[AMD] Human! Bridging ${CallSid} to ${agentNumber}`);
    } catch(e) { console.error('Bridge error:', e.message); }
  }

  res.sendStatus(200);
});

// ── TwiML: hold music while AMD runs ──────────────────────────────────────
app.all('/twiml/answer', (req, res) => {
  res.type('text/xml');
  res.send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Play loop="5">https://demo.twilio.com/docs/classic.mp3</Play>
</Response>`);
});

// ── TwiML: bridge human lead to agent ─────────────────────────────────────
app.all('/twiml/bridge', (req, res) => {
  const agentNumber = req.query.agentNumber || req.body.agentNumber;
  const fromNumber  = req.query.fromNumber  || req.body.fromNumber;
  res.type('text/xml');
  res.send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Dial callerId="${fromNumber}" timeout="30" timeLimit="3600">
    <Number>${agentNumber}</Number>
  </Dial>
</Response>`);
});

// ── TwiML: voicemail drop ──────────────────────────────────────────────────
app.all('/twiml/voicemail-drop', (req, res) => {
  const msg = req.query.msg || req.body.msg || 'Hi, this is a message for you. Please call us back. Thank you.';
  res.type('text/xml');
  res.send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Pause length="2"/>
  <Say voice="Polly.Joanna">${msg}</Say>
  <Hangup/>
</Response>`);
});

// ── Health check ───────────────────────────────────────────────────────────
app.get('/', (req, res) => res.json({ status: 'PowerDial server running', version: '2.0' }));

const PORT = process.env.PORT || 8080;
app.listen(PORT, () => console.log(`PowerDial v2 running on port ${PORT}`));
