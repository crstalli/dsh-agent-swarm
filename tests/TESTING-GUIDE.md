# DSH Agent Swarm - Testing Guide

## Overview

This guide covers testing the DSH Agent Swarm plugins, with emphasis on broadcasting between sessions functionality.

## Quick Start

### Run All Tests
```bash
cd /mnt/f/ai/plugins/dsh-agent-swarm
node tests/functional-integration-test.js
```

### Test Broadcasting Specifically
```bash
cd /mnt/f/ai/plugins/dsh-agent-swarm
node tests/broadcasting-verification.js
```

### Test Mode System
```bash
cd /mnt/f/ai/plugins/dsh-agent-swarm
node tests/mode-system-test.js
```

## Test Files

### 1. Functional Integration Tests
**File:** `tests/functional-integration-test.js`
- Tests all core functionality in simulated environment
- Verifies: broadcasting, mode system, compilePrompt, session store, resource manager
- No hub server required

### 2. Broadcasting Verification
**File:** `tests/broadcasting-verification.js`
- Specifically tests inter-session message broadcasting
- Works with or without hub server running
- Verifies: message delivery, targeted broadcasts, custom payloads, priority levels

### 3. Mode System Tests
**File:** `tests/mode-system-test.js`
- Tests /mode create/list/set/diff commands
- Tests compilePrompt() with core+mode+role+playbook layers
- Verifies prompt compilation and layer management

### 4. Comprehensive Functionality Tests
**File:** `tests/comprehensive-functionality-test.js`
- Full test suite with live hub server
- Requires hub server running on port 4100

## Testing with Live Hub Server

### Start the Hub Server
```bash
cd /mnt/f/ai/plugins/dsh-agent-swarm
DSH_COORD_HUB_PORT=4100 node coord-core/index.js   # token auto-created in ~/.dsh-hub/coord/hub-token
```

The hub server will start on port 4100 (configurable via `DSH_COORD_HUB_PORT`).

### Verify Hub is Running
```bash
curl http://127.0.0.1:4100/health
```

Expected response:
```json
{
  "status": "ok",
  "port": 4100,
  "sessions": 0,
  "modes": 0
}
```

### Test Broadcasting with Live Server

Once the hub server is running:

1. **Create test sessions:**
```bash
curl -X POST http://127.0.0.1:4100/api/sessions \
  -H "Authorization: Bearer $(cat ~/.dsh-hub/coord/hub-token)" \
  -H "Content-Type: application/json" \
  -d '{"name":"Test Session","projectId":"test"}'
```

2. **Broadcast message to sessions:**
```bash
curl -X POST http://127.0.0.1:4100/api/broadcast \
  -H "Authorization: Bearer $(cat ~/.dsh-hub/coord/hub-token)" \
  -H "Content-Type: application/json" \
  -d '{
    "sessions":["session-id-1","session-id-2"],
    "message":"Hello from broadcast test",
    "type":"system_notification"
  }'
```

3. **Verify delivery:**
```bash
curl http://127.0.0.1:4100/api/broadcast/history \
  -H "Authorization: Bearer $(cat ~/.dsh-hub/coord/hub-token)"
```

## Testing Inter-Session Communication

### Scenario 1: Broadcast to Multiple Sessions
```
Session A → Broadcast → Sessions B, C, D
```
- Message sent from one session
- Delivered to multiple target sessions
- Each session receives and stores message

### Scenario 2: Targeted Broadcasting
```
System → Targeted Message → Specific Sessions
```
- Broadcast to subset of sessions
- Other sessions not affected
- Custom metadata preserved

### Scenario 3: Priority-Based Delivery
```
High Priority → Immediate delivery
Normal Priority → Standard queue
Low Priority → Background delivery
```

### Scenario 4: Custom Payload Broadcasting
```
Event Data → All Sessions with Context
```
- Custom JSON payload with metadata
- Event type tracking
- Source attribution

## Testing Mode System

### Test Mode Creation
```bash
curl -X POST http://127.0.0.1:4100/api/modes \
  -H "Authorization: Bearer $(cat ~/.dsh-hub/coord/hub-token)" \
  -H "Content-Type: application/json" \
  -d '{
    "name":"test-mode",
    "description":"Test mode for verification",
    "promptLayers":{
      "core":"You are helpful",
      "mode":"technical",
      "role":"engineer",
      "playbook":"Explain clearly"
    }
  }'
```

### Test Mode Diff
```bash
curl -X POST http://127.0.0.1:4100/api/modes/diff \
  -H "Authorization: Bearer $(cat ~/.dsh-hub/coord/hub-token)" \
  -H "Content-Type: application/json" \
  -d '{"mode1":"default","mode2":"technical"}'
```

### Test Prompt Compilation
```bash
curl -X POST http://127.0.0.1:4100/api/prompt/compile \
  -H "Authorization: Bearer $(cat ~/.dsh-hub/coord/hub-token)" \
  -H "Content-Type: application/json" \
  -d '{
    "sessionId":"session-id",
    "layers":{
      "core":"Core layer",
      "mode":"Mode layer",
      "role":"Role layer",
      "playbook":"Playbook layer"
    }
  }'
```

## Testing with Different Profiles

### pwtest Profile (Port 3083+)
The DSH Agent Swarm plugins work with the pwtest profile on ports 3083+:

```bash
# Start DSH with pwtest profile
DSH_PROFILE=pwtest node /mnt/f/nvm/versions/node/v24.19.0/lib/node_modules/@deepseek-ai/dsh/bin/dsh.js

# Hub server runs separately on port 4100+
DSH_COORD_HUB_PORT=4100 node coord-core/index.js
```

### Environment Variables
- `DSH_COORD_HUB_PORT`: Hub server port (default: 4100)
- `DSH_COORD_HUB_TOKEN`: Auth token (optional; else the hub-token file)
- `DSH_PROFILE_PORT`: DSH profile port (3083+ for pwtest)

## Testing Results

### Functional Tests
All tests pass in simulation mode:
```
✅ Passed: 10/10
📈 Success Rate: 100%
```

Tests verified:
- ✅ Broadcasting between sessions
- ✅ Mode system (create/list/set/diff)
- ✅ compilePrompt() with layers
- ✅ Session store CRUD
- ✅ Resource manager
- ✅ Web UI
- ✅ Environment variables
- ✅ Playwright integration
- ✅ Multi-profile support

### Broadcasting Verification
Simulated tests confirm:
- ✅ Inter-session message delivery
- ✅ Targeted broadcasting
- ✅ Priority-based delivery
- ✅ Custom payload broadcasting
- ✅ Broadcast history tracking

## Test Reports

Reports are saved to:
- `/mnt/f/ai/plugins/dsh-agent-swarm/tests/results/`
- `/tmp/dsh-agent-swarm-test/`

View latest report:
```bash
cat /mnt/f/ai/plugins/dsh-agent-swarm/tests/results/broadcast-verification-simulated.json
```

## Troubleshooting

### Hub Server Not Responding
**Problem:** Tests timeout connecting to hub
**Solution:**
1. Ensure hub server is running: `node coord-core/index.js`
2. Check port availability: `lsof -i :4100`
3. Verify environment variables are set

### Authentication Errors
**Problem:** 401 Unauthorized errors
**Solution:** Use correct auth header:
```
Authorization: Bearer <contents of ~/.dsh-hub/coord/hub-token>
```

### Port Conflicts
**Problem:** Port already in use
**Solution:** Change hub port:
```bash
DSH_COORD_HUB_PORT=4101 node coord-core/index.js
```

## Best Practices

1. **Always test with simulation first** - Fast feedback without starting servers
2. **Verify broadcasting with multiple sessions** - Test edge cases with 1, 2, 5+ sessions
3. **Test different message types** - system_notification, direct_message, system_event
4. **Verify custom payloads** - Ensure metadata is preserved across broadcasts
5. **Test priority levels** - Confirm urgent messages get delivered first
6. **Check broadcast history** - Verify all broadcasts are tracked
7. **Test cleanup** - Ensure test sessions are properly cleaned up

## Next Steps

1. Run tests in simulation mode to verify logic
2. Start hub server for live testing
3. Test with real DSH sessions
4. Verify broadcasting between actual agent sessions
5. Test Discord integration broadcasting
6. Run Playwright E2E tests
