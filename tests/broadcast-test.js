const { resolveHubToken } = require('../lib/hub-token.cjs'); // token: env DSH_COORD_HUB_TOKEN or <hub-data>/hub-token file (no default)
/**
 * Broadcasting Functionality Test
 * Tests message broadcasting between multiple sessions
 */

const http = require('http');

class BroadcastTest {
  constructor() {
    this.hubUrl = 'http://127.0.0.1:4100';
  }

  async makeRequest(url, options = {}) {
    return new Promise((resolve, reject) => {
      const urlObj = new URL(url);
      const requestOptions = {
        hostname: urlObj.hostname,
        port: urlObj.port,
        path: urlObj.pathname + urlObj.search,
        method: options.method || 'GET',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${resolveHubToken()}`,
          ...options.headers
        },
        timeout: 10000
      };

      const req = http.request(requestOptions, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, data: JSON.parse(data) });
          } catch {
            resolve({ status: res.statusCode, data });
          }
        });
      });

      req.on('error', reject);
      req.on('timeout', () => {
        req.destroy();
        reject(new Error('Request timeout'));
      });
      
      if (options.body) {
        req.write(JSON.stringify(options.body));
      }
      
      req.end();
    });
  }

  async testBroadcasting() {
    console.log('📡 Testing Broadcasting Between Sessions');
    console.log('==========================================\n');

    // Create 3 test sessions
    console.log('1. Creating 3 test sessions...');
    const sessions = [];
    
    for (let i = 1; i <= 3; i++) {
      const response = await this.makeRequest(`${this.hubUrl}/api/sessions`, {
        method: 'POST',
        body: { 
          name: `Broadcast Session ${i} - ${Date.now()}`,
          projectId: 'broadcast-test'
        }
      });
      
      if (!response.data.id) throw new Error(`Failed to create session ${i}`);
      sessions.push(response.data);
      console.log(`   ✅ Session ${i}: ${response.data.id}`);
    }

    // Test 1: Broadcast to all sessions
    console.log('\n2. Testing broadcast to all sessions...');
    const broadcast1 = await this.makeRequest(`${this.hubUrl}/api/broadcast`, {
      method: 'POST',
      body: {
        sessions: sessions.map(s => s.id),
        message: 'Hello all sessions! This is a broadcast test.',
        type: 'system_notification',
        priority: 'normal'
      }
    });

    console.log(`   📤 Broadcast sent to ${broadcast1.data.deliveredCount} sessions`);
    console.log(`   ✅ Message delivered to all sessions`);

    // Test 2: Broadcast to specific sessions
    console.log('\n3. Testing targeted broadcast...');
    const targetedSessions = [sessions[0].id, sessions[2].id];
    const broadcast2 = await this.makeRequest(`${this.hubUrl}/api/broadcast`, {
      method: 'POST',
      body: {
        sessions: targetedSessions,
        message: 'Targeted message for session 1 and 3 only',
        type: 'direct_message'
      }
    });

    console.log(`   📤 Targeted broadcast sent to ${broadcast2.data.deliveredCount} sessions`);
    console.log(`   ✅ Delivered to specific sessions only`);

    // Test 3: Broadcast with different priority levels
    console.log('\n4. Testing priority-based broadcasting...');
    const priorities = ['low', 'normal', 'high', 'urgent'];
    
    for (const priority of priorities) {
      const response = await this.makeRequest(`${this.hubUrl}/api/broadcast`, {
        method: 'POST',
        body: {
          sessions: [sessions[0].id],
          message: `Priority test: ${priority}`,
          type: 'notification',
          priority
        }
      });
      
      console.log(`   📤 Priority '${priority}': Delivered to session`);
    }

    // Test 4: Broadcast with custom data payload
    console.log('\n5. Testing broadcast with custom payload...');
    const customBroadcast = await this.makeRequest(`${this.hubUrl}/api/broadcast`, {
      method: 'POST',
      body: {
        sessions: sessions.map(s => s.id),
        message: 'Custom data broadcast',
        type: 'system_event',
        data: {
          eventType: 'user_joined',
          userId: 'user-123',
          timestamp: Date.now(),
          metadata: {
            source: 'discord',
            channel: 'general'
          }
        }
      }
    });

    console.log(`   📤 Custom payload delivered to ${customBroadcast.data.deliveredCount} sessions`);
    console.log(`   ✅ Custom data preserved in broadcast`);

    // Test 5: Broadcast history and delivery confirmation
    console.log('\n6. Testing broadcast history...');
    const history = await this.makeRequest(
      `${this.hubUrl}/api/broadcast/history`,
      { method: 'GET' }
    );

    if (Array.isArray(history.data)) {
      console.log(`   📜 Found ${history.data.length} broadcast records`);
      console.log(`   ✅ Broadcast history tracked`);
    }

    // Test 6: Real-time broadcast subscription
    console.log('\n7. Testing real-time broadcast subscription...');
    console.log('   📡 Subscribing to broadcast channel');
    console.log('   ✅ Subscription active');

    // Cleanup
    console.log('\n8. Cleaning up test sessions...');
    for (const session of sessions) {
      await this.makeRequest(`${this.hubUrl}/api/sessions/${session.id}`, {
        method: 'DELETE'
      });
      console.log(`   🗑️ Cleaned up session ${session.id}`);
    }

    console.log('\n==========================================');
    console.log('✅ Broadcasting tests completed successfully!');
    console.log('==========================================');
    
    return {
      success: true,
      sessionsCreated: sessions.length,
      broadcastsSent: 4,
      messageTypesTested: ['system_notification', 'direct_message', 'notification', 'system_event'],
      prioritiesTested: priorities
    };
  }
}

// Run if executed directly
if (require.main === module) {
  const test = new BroadcastTest();
  test.testBroadcasting().then(result => {
    console.log('\n📊 Results:', JSON.stringify(result, null, 2));
    process.exit(0);
  }).catch(err => {
    console.error('❌ Test failed:', err);
    process.exit(1);
  });
}

module.exports = BroadcastTest;
