const express = require('express');
const cors = require('cors');
const twilio = require('twilio');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: false }));

// Maps callSid → { status, agentNumber, ... }
const calls = {};

// ── POST /call — initiate an outbound call ────────────────────────────────
app.post('/call', async (req, res) => {
  const { accountSid, authToken, fromNumber, toNumber, agentNumber, leadIndex } = req.body;
  if (!accountSid || !authToken || !fromNumber || !toNumber || !agentNumber) {
    return res.status(400).json({ error: 'Missing required fields' });
  }
  try {
    const client = twilio(accountSid, authToken);
    const baseUrl = process.env.BASE_URL || `${req.protocol}://${req.get('host')}`;

    const call = await client.calls.create({
      to: toNumber,
      from: fromNumber,
      // The moment the lead picks up, Twilio immediately calls YOUR phone and bridges them together.
      // No AMD delay, no hold music — instant connection.
      url: `${baseUrl}/twiml/bridge?agentNumber=${encodeURIComponent(agentNumber)}&fromNumber=${encodeURIComponent(fromNumber)}`,
      statusCallback: `${baseUrl}/status`,
      statusCallbackEvent: ['initiated', 'ringing', 'answered', 'completed'],
      statusCallbackMethod: 'POST',
    });

    calls[call.sid] = {
      status: 'initiated',
      agentNumber,
      leadIndex,
      accountSid,
      authToken,
      fromNumber,
    };

    res.json({ callSid: call.sid });
  } catch (err) {
    console.error('Call error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /call-status/:sid — poll call state from frontend ─────────────────
app.get('/call-status/:sid', (req, res) => {
  const call = calls[req.params.sid];
  if (!call) return res.status(404).json({ error: 'Not found' });
  res.json(call);
});

// ── POST /hangup — hang up a call ─────────────────────────────────────────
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

// ── POST /status — Twilio status callback ─────────────────────────────────
app.post('/status', (req, res) => {
  const { CallSid, CallStatus } = req.body;
  if (calls[CallSid]) {
    calls[CallSid].status = CallStatus;
    // Map Twilio's "in-progress" to "answered" so frontend shows live alert
    if (CallStatus === 'in-progress') calls[CallSid].status = 'answered';
    console.log(`[STATUS] ${CallSid} → ${CallStatus}`);
  }
  res.sendStatus(200);
});

// ── POST /twiml/bridge — instantly dials agent when lead picks up ─────────
// This runs the moment the lead answers. Twilio calls the agent number,
// and when the agent picks up their phone they're live with the lead.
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

// ── Health check ───────────────────────────────────────────────────────────
app.get('/', (req, res) => res.json({ status: 'PowerDial server running' }));

const PORT = process.env.PORT || 8080;
app.listen(PORT, () => console.log(`PowerDial server running on port ${PORT}`));
