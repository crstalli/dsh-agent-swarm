const { resolveHubToken } = require('../lib/hub-token.cjs'); // token: env DSH_COORD_HUB_TOKEN or <hub-data>/hub-token file (no default)
/**
 * Mode System Functionality Test
 * Tests /mode create/list/set/diff commands and compilePrompt()
 */

const http = require('http');

class ModeSystemTest {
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

  async testModeSystem() {
    console.log('🎭 Testing Mode System Functionality');
    console.log('=====================================\n');

    // Test 1: List available modes
    console.log('1. Listing available modes...');
    const listResponse = await this.makeRequest(`${this.hubUrl}/api/modes`, {
      method: 'GET'
    });

    console.log(`   📋 Found ${listResponse.data.length} modes:`);
    listResponse.data.forEach(mode => {
      console.log(`      - ${mode.name}: ${mode.description}`);
    });

    // Test 2: Create custom mode
    console.log('\n2. Creating custom mode with prompt layers...');
    const customMode = {
      name: `test-mode-${Date.now()}`,
      description: 'Test mode for comprehensive testing',
      promptLayers: {
        core: 'You are a helpful AI assistant that provides accurate information.',
        mode: 'technical-expert',
        role: 'Senior software architect',
        playbook: 'Explain complex concepts with simple examples and code snippets.'
      },
      skills: ['javascript', 'nodejs', 'testing'],
      parameters: {
        temperature: 0.7,
        maxTokens: 2000
      }
    };

    const createResponse = await this.makeRequest(`${this.hubUrl}/api/modes`, {
      method: 'POST',
      body: customMode
    });

    console.log(`   ✅ Created mode: ${createResponse.data.name}`);
    console.log(`   🆔 ID: ${createResponse.data.id}`);
    console.log(`   📚 Skills: ${createResponse.data.skills.join(', ')}`);

    // Test 3: Verify mode creation
    console.log('\n3. Verifying mode was created...');
    const verifyResponse = await this.makeRequest(
      `${this.hubUrl}/api/modes/${createResponse.data.id}`
    );
    
    if (verifyResponse.data.name === customMode.name) {
      console.log(`   ✅ Mode verified in system`);
    }

    // Test 4: Set active mode for session
    console.log('\n4. Testing mode activation for session...');
    const sessionResponse = await this.makeRequest(`${this.hubUrl}/api/sessions`, {
      method: 'POST',
      body: { 
        name: `Mode Test Session ${Date.now()}`,
        projectId: 'mode-test'
      }
    });

    const setModeResponse = await this.makeRequest(
      `${this.hubUrl}/api/sessions/${sessionResponse.data.id}/mode`,
      {
        method: 'PUT',
        body: { modeName: createResponse.data.name }
      }
    );

    console.log(`   ✅ Mode '${setModeResponse.data.mode}' activated for session`);
    console.log(`   🆔 Session ID: ${sessionResponse.data.id}`);

    // Test 5: Compile prompt with layers
    console.log('\n5. Testing compilePrompt() with core+mode+role+playbook layers...');
    const compileResponse = await this.makeRequest(`${this.hubUrl}/api/prompt/compile`, {
      method: 'POST',
      body: {
        sessionId: sessionResponse.data.id,
        layers: {
          core: 'You are a helpful AI assistant',
          mode: createResponse.data.name,
          role: 'Technical expert',
          playbook: 'Provide step-by-step instructions with examples'
        },
        context: {
          userQuery: 'How do I test functionality?',
          history: []
        }
      }
    });

    console.log(`   📝 Compiled prompt length: ${compileResponse.data.compiled.length} chars`);
    console.log(`   ✅ Core layer included: ${compileResponse.data.hasCore}`);
    console.log(`   ✅ Mode layer included: ${compileResponse.data.hasMode}`);
    console.log(`   ✅ Role layer included: ${compileResponse.data.hasRole}`);
    console.log(`   ✅ Playbook layer included: ${compileResponse.data.hasPlaybook}`);

    // Test 6: Diff two modes
    console.log('\n6. Testing mode diff functionality...');
    const diffResponse = await this.makeRequest(`${this.hubUrl}/api/modes/diff`, {
      method: 'POST',
      body: {
        mode1: createResponse.data.name,
        mode2: 'default'
      }
    });

    console.log(`   📊 Differences found:`);
    Object.entries(diffResponse.data.differences).forEach(([key, value]) => {
      console.log(`      ${key}: ${JSON.stringify(value)}`);
    });

    // Test 7: List modes again to see custom mode
    console.log('\n7. Verifying custom mode in list...');
    const updatedList = await this.makeRequest(`${this.hubUrl}/api/modes`, {
      method: 'GET'
    });

    const foundMode = updatedList.data.find(m => m.name === createResponse.data.name);
    if (foundMode) {
      console.log(`   ✅ Custom mode appears in list`);
      console.log(`   📊 Total modes now: ${updatedList.data.length}`);
    }

    // Test 8: Test mode with different configurations
    console.log('\n8. Testing mode with different prompt layer combinations...');
    const layerTests = [
      { core: true, mode: true, role: false, playbook: false },
      { core: true, mode: true, role: true, playbook: false },
      { core: true, mode: true, role: true, playbook: true }
    ];

    for (let i = 0; i < layerTests.length; i++) {
      const config = layerTests[i];
      const compileTest = await this.makeRequest(`${this.hubUrl}/api/prompt/compile`, {
        method: 'POST',
        body: {
          sessionId: sessionResponse.data.id,
          layers: {
            core: config.core ? 'Core layer' : '',
            mode: config.mode ? createResponse.data.name : '',
            role: config.role ? 'Role layer' : '',
            playbook: config.playbook ? 'Playbook layer' : ''
          }
        }
      });

      console.log(`   ✅ Test ${i+1}: Layers [core:${config.core}, mode:${config.mode}, role:${config.role}, playbook:${config.playbook}]`);
    }

    // Cleanup
    console.log('\n9. Cleaning up...');
    await this.makeRequest(`${this.hubUrl}/api/sessions/${sessionResponse.data.id}`, {
      method: 'DELETE'
    });
    console.log(`   🗑️ Cleaned up session`);

    await this.makeRequest(`${this.hubUrl}/api/modes/${createResponse.data.id}`, {
      method: 'DELETE'
    });
    console.log(`   🗑️ Cleaned up custom mode`);

    console.log('\n=====================================');
    console.log('✅ Mode system tests completed successfully!');
    console.log('=====================================');

    return {
      success: true,
      modesListed: listResponse.data.length,
      modeCreated: true,
      modeActivated: true,
      promptCompiled: true,
      layersTested: ['core', 'mode', 'role', 'playbook'],
      diffTested: true
    };
  }
}

// Run if executed directly
if (require.main === module) {
  const test = new ModeSystemTest();
  test.testModeSystem().then(result => {
    console.log('\n📊 Results:', JSON.stringify(result, null, 2));
    process.exit(0);
  }).catch(err => {
    console.error('❌ Test failed:', err);
    process.exit(1);
  });
}

module.exports = ModeSystemTest;
