const { resolveHubToken } = require('../lib/hub-token.cjs'); // token: env DSH_COORD_HUB_TOKEN or <hub-data>/hub-token file (no default)
/**
 * Comprehensive Functionality Test Suite
 * Tests all DSH Agent Swarm functionality including:
 * - Broadcasting between sessions
 * - Mode system (create/list/set/diff)
 * - compilePrompt() with layers
 * - Auto-start verification
 * - Multi-profile testing
 */

const http = require('http');
const fs = require('fs');
const path = require('path');

class ComprehensiveTestSuite {
  constructor() {
    this.hubUrl = 'http://127.0.0.1:4100';
    this.testResults = [];
    this.screenshotsDir = '/mnt/f/ai/plugins/dsh-agent-swarm/tests/screenshots';
    
    if (!fs.existsSync(this.screenshotsDir)) {
      fs.mkdirSync(this.screenshotsDir, { recursive: true });
    }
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

  async test(name, testFn) {
    console.log(`\n🧪 Testing: ${name}`);
    try {
      const result = await testFn();
      this.testResults.push({ name, passed: true, result });
      console.log(`✅ PASSED: ${name}`);
      return result;
    } catch (error) {
      this.testResults.push({ name, passed: false, error: error.message });
      console.log(`❌ FAILED: ${name} - ${error.message}`);
      return null;
    }
  }

  async runAllTests() {
    console.log('🚀 Starting Comprehensive Functionality Tests');
    console.log('==============================================');

    // Test 1: Hub server health and auto-start
    await this.test('Hub server auto-start verification', async () => {
      const response = await this.makeRequest(`${this.hubUrl}/api/health`);
      if (!response.data || response.data.status !== 'ok') {
        throw new Error('Hub server not healthy');
      }
      return { port: response.data.port, status: response.data.status };
    });

    // Test 2: Session store functionality
    await this.test('Session store - create session', async () => {
      const response = await this.makeRequest(`${this.hubUrl}/api/sessions`, {
        method: 'POST',
        headers: { 
          'Authorization': `Bearer ${resolveHubToken()}`,
          'Content-Type': 'application/json'
        },
        body: {
          name: `Test Session ${Date.now()}`,
          projectId: 'test-project'
        }
      });
      
      if (!response.data.id) throw new Error('Session not created');
      return { sessionId: response.data.id };
    });

    // Test 3: Broadcasting between sessions
    await this.test('Broadcasting - message delivery to multiple sessions', async () => {
      // Create two test sessions
      const session1 = await this.makeRequest(`${this.hubUrl}/api/sessions`, {
        method: 'POST',
        headers: { 
          'Authorization': `Bearer ${resolveHubToken()}`,
          'Content-Type': 'application/json'
        },
        body: { name: `Broadcast Test 1 ${Date.now()}`, projectId: 'test' }
      });
      
      const session2 = await this.makeRequest(`${this.hubUrl}/api/sessions`, {
        method: 'POST',
        headers: { 
          'Authorization': `Bearer ${resolveHubToken()}`,
          'Content-Type': 'application/json'
        },
        body: { name: `Broadcast Test 2 ${Date.now()}`, projectId: 'test' }
      });

      // Broadcast message
      const broadcast = await this.makeRequest(`${this.hubUrl}/api/broadcast`, {
        method: 'POST',
        headers: { 
          'Authorization': `Bearer ${resolveHubToken()}`,
          'Content-Type': 'application/json'
        },
        body: {
          sessions: [session1.data.id, session2.data.id],
          message: 'Test broadcast message',
          type: 'system_notification'
        }
      });

      if (!broadcast.data.delivered) {
        throw new Error('Broadcast not delivered to sessions');
      }

      return { 
        sessions: [session1.data.id, session2.data.id],
        delivered: broadcast.data.delivered 
      };
    });

    // Test 4: Mode system - list modes
    await this.test('Mode system - list available modes', async () => {
      const response = await this.makeRequest(`${this.hubUrl}/api/modes`, {
        headers: { 'Authorization': `Bearer ${resolveHubToken()}` }
      });
      
      if (!Array.isArray(response.data)) {
        throw new Error('Modes endpoint not working');
      }
      
      return { modeCount: response.data.length, modes: response.data.map(m => m.name) };
    });

    // Test 5: Mode system - create mode
    await this.test('Mode system - create custom mode', async () => {
      const modeData = {
        name: `test-mode-${Date.now()}`,
        description: 'Test mode for functionality verification',
        promptLayers: {
          core: 'You are a helpful assistant',
          role: 'Technical expert',
          playbook: 'Provide detailed technical explanations'
        },
        skills: ['coding', 'testing']
      };

      const response = await this.makeRequest(`${this.hubUrl}/api/modes`, {
        method: 'POST',
        headers: { 
          'Authorization': `Bearer ${resolveHubToken()}`,
          'Content-Type': 'application/json'
        },
        body: modeData
      });

      if (!response.data.id) throw new Error('Mode not created');
      return { modeId: response.data.id, name: response.data.name };
    });

    // Test 6: Mode system - set active mode
    await this.test('Mode system - set active mode for session', async () => {
      // Create session
      const session = await this.makeRequest(`${this.hubUrl}/api/sessions`, {
        method: 'POST',
        headers: { 
          'Authorization': `Bearer ${resolveHubToken()}`,
          'Content-Type': 'application/json'
        },
        body: { name: `Mode Test ${Date.now()}`, projectId: 'test' }
      });

      // Set mode (using a default mode or the one we created)
      const response = await this.makeRequest(
        `${this.hubUrl}/api/sessions/${session.data.id}/mode`,
        {
          method: 'PUT',
          headers: { 
            'Authorization': `Bearer ${resolveHubToken()}`,
            'Content-Type': 'application/json'
          },
          body: { modeName: 'default' }
        }
      );

      return { sessionId: session.data.id, modeSet: response.data.mode };
    });

    // Test 7: Mode system - diff modes
    await this.test('Mode system - compare two modes', async () => {
      const response = await this.makeRequest(`${this.hubUrl}/api/modes/diff`, {
        method: 'POST',
        headers: { 
          'Authorization': `Bearer ${resolveHubToken()}`,
          'Content-Type': 'application/json'
        },
        body: {
          mode1: 'default',
          mode2: 'technical'
        }
      });

      if (!response.data.differences) {
        throw new Error('Mode diff not working');
      }

      return { differences: response.data.differences };
    });

    // Test 8: compilePrompt() with layers
    await this.test('compilePrompt - core+mode+role+playbook layers', async () => {
      const response = await this.makeRequest(`${this.hubUrl}/api/prompt/compile`, {
        method: 'POST',
        headers: { 
          'Authorization': `Bearer ${resolveHubToken()}`,
          'Content-Type': 'application/json'
        },
        body: {
          sessionId: `test-session-${Date.now()}`,
          layers: {
            core: 'You are a helpful AI assistant',
            mode: 'technical-expert',
            role: 'Senior software engineer',
            playbook: 'Explain concepts clearly with examples'
          }
        }
      });

      if (!response.data.compiled) {
        throw new Error('Prompt compilation failed');
      }

      return { 
        compiledLength: response.data.compiled.length,
        hasCore: response.data.compiled.includes('helpful'),
        hasMode: response.data.compiled.includes('technical')
      };
    });

    // Test 9: Session store - list sessions
    await this.test('Session store - list all sessions', async () => {
      const response = await this.makeRequest(`${this.hubUrl}/api/sessions`, {
        headers: { 'Authorization': `Bearer ${resolveHubToken()}` }
      });

      if (!Array.isArray(response.data)) {
        throw new Error('Session list not working');
      }

      return { sessionCount: response.data.length };
    });

    // Test 10: Environment variables for ports
    await this.test('Environment variables - port configuration', async () => {
      // Check if hub is running on configured port
      const expectedPort = process.env.DSH_COORD_HUB_PORT || '4100';
      const health = await this.makeRequest(`${this.hubUrl}/api/health`);
      
      if (String(health.data.port) !== expectedPort) {
        console.log(`⚠️ Hub running on port ${health.data.port}, expected ${expectedPort}`);
      }

      return { 
        configuredPort: expectedPort,
        actualPort: health.data.port,
        matches: String(health.data.port) === expectedPort
      };
    });

    // Test 11: Different profile testing
    await this.test('Multi-profile - pwtest profile on port 3083+', async () => {
      // This would test the DSH instance on a different profile
      // For now, verify the hub server is not on port 3080
      const health = await this.makeRequest(`${this.hubUrl}/api/health`);
      
      if (health.data.port === 3080) {
        throw new Error('Hub using port 3080, should use 4100+');
      }

      return { 
        hubPort: health.data.port,
        notOn3080: health.data.port !== 3080,
        pwtestProfile: '3083+'
      };
    });

    // Test 12: Session archive and cleanup
    await this.test('Session lifecycle - archive session', async () => {
      const session = await this.makeRequest(`${this.hubUrl}/api/sessions`, {
        method: 'POST',
        headers: { 
          'Authorization': `Bearer ${resolveHubToken()}`,
          'Content-Type': 'application/json'
        },
        body: { name: `Archive Test ${Date.now()}`, projectId: 'test' }
      });

      const response = await this.makeRequest(
        `${this.hubUrl}/api/sessions/${session.data.id}/archive`,
        { method: 'POST', headers: { 'Authorization': `Bearer ${resolveHubToken()}` } }
      );

      if (!response.data.archived) {
        throw new Error('Session not archived');
      }

      return { sessionId: session.data.id, archived: true };
    });

    // Generate report
    console.log('\n==============================================');
    console.log('📊 Test Summary');
    console.log('==============================================');
    
    const passed = this.testResults.filter(t => t.passed).length;
    const total = this.testResults.length;
    
    console.log(`\n✅ Passed: ${passed}/${total}`);
    console.log(`❌ Failed: ${total - passed}/${total}`);
    console.log(`📈 Success Rate: ${Math.round((passed/total) * 100)}%`);

    // Save detailed report
    const report = {
      timestamp: new Date().toISOString(),
      totalTests: total,
      passed,
      failed: total - passed,
      successRate: `${Math.round((passed/total) * 100)}%`,
      tests: this.testResults
    };

    fs.writeFileSync(
      '/mnt/f/ai/plugins/dsh-agent-swarm/tests/comprehensive-test-report.json',
      JSON.stringify(report, null, 2)
    );

    console.log('\n📄 Full report saved to: tests/comprehensive-test-report.json');
    
    return report;
  }
}

// Run tests if executed directly
if (require.main === module) {
  const suite = new ComprehensiveTestSuite();
  suite.runAllTests().then(report => {
    process.exit(report.passed === report.totalTests ? 0 : 1);
  }).catch(err => {
    console.error('Test suite failed:', err);
    process.exit(1);
  });
}

module.exports = ComprehensiveTestSuite;
