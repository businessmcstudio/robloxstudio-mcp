import request from 'supertest';
import { createHttpServer } from '../http-server.js';
import { RobloxStudioTools } from '../tools/index.js';
import { BridgeService } from '../bridge-service.js';
import { Application } from 'express';

describe('HTTP Server', () => {
  let app: Application & any;
  let bridge: BridgeService;
  let tools: RobloxStudioTools;

  beforeEach(() => {
    bridge = new BridgeService();
    tools = new RobloxStudioTools(bridge);
    app = createHttpServer(tools, bridge);
  });

  afterEach(() => {
    bridge.clearAllPendingRequests();
  });

  describe('Health Check', () => {
    test('should return health status', async () => {
      const response = await request(app)
        .get('/health')
        .expect(200);

      expect(response.body).toMatchObject({
        status: 'ok',
        service: 'robloxstudio-mcp',
        pluginConnected: false,
        mcpServerActive: false
      });
    });
  });

  describe('Plugin Connection Management', () => {
    test('should handle plugin ready notification', async () => {
      const response = await request(app)
        .post('/ready')
        .send({ instanceId: 'test-1', role: 'edit' })
        .expect(200);

      expect(response.body).toMatchObject({ success: true, assignedRole: 'edit' });
      expect(app.isPluginConnected()).toBe(true);
    });

    test('should handle plugin disconnect', async () => {
      await request(app).post('/ready').send({ instanceId: 'test-1', role: 'edit' }).expect(200);
      expect(app.isPluginConnected()).toBe(true);

      const response = await request(app)
        .post('/disconnect')
        .send({ instanceId: 'test-1' })
        .expect(200);

      expect(response.body).toEqual({ success: true });
      expect(app.isPluginConnected()).toBe(false);
    });

    test('should clear pending requests on disconnect', async () => {
      await request(app).post('/ready').send({ instanceId: 'test-1', role: 'edit' }).expect(200);

      const p1 = bridge.sendRequest('/api/test1', {});
      const p2 = bridge.sendRequest('/api/test2', {});
      p1.catch(() => {});
      p2.catch(() => {});

      expect(bridge.getPendingRequest()).toBeTruthy();

      await request(app).post('/disconnect').send({ instanceId: 'test-1' }).expect(200);

      expect(bridge.getPendingRequest()).toBeNull();
    });

    test('should detect stale instances', () => {
      bridge.registerInstance('stale-1', 'edit');
      expect(app.isPluginConnected()).toBe(true);

      bridge.unregisterInstance('stale-1');
      expect(app.isPluginConnected()).toBe(false);
    });
  });

  describe('Polling Endpoint', () => {
    test('should return 503 when MCP server is not active', async () => {
      await request(app).post('/ready').send({ instanceId: 'test-1', role: 'edit' }).expect(200);

      const response = await request(app)
        .get('/poll')
        .expect(503);

      expect(response.body).toMatchObject({
        error: 'MCP server not connected',
        pluginConnected: true,
        mcpConnected: false,
        request: null
      });
    });

    test('should return pending request when MCP is active', async () => {
      await request(app).post('/ready').send({ instanceId: 'test-1', role: 'edit' }).expect(200);
      app.setMCPServerActive(true);

      const pendingRequest = bridge.sendRequest('/api/test', { data: 'test' });
      pendingRequest.catch(() => {});

      const response = await request(app)
        .get('/poll')
        .expect(200);

      expect(response.body).toMatchObject({
        request: {
          endpoint: '/api/test',
          data: { data: 'test' }
        },
        mcpConnected: true,
        pluginConnected: true
      });
      expect(response.body.requestId).toBeTruthy();
    });

    test('should route requests to the polling instance by its role', async () => {
      await request(app).post('/ready').send({ instanceId: 'edit-1', role: 'edit' }).expect(200);
      await request(app).post('/ready').send({ instanceId: 'server-1', role: 'server' }).expect(200);
      app.setMCPServerActive(true);

      const toServer = bridge.sendRequest('/api/server-only', {}, 'server');
      toServer.catch(() => {});

      const editPoll = await request(app).get('/poll').query({ instanceId: 'edit-1' }).expect(200);
      expect(editPoll.body.request).toBeNull();

      const serverPoll = await request(app).get('/poll').query({ instanceId: 'server-1' }).expect(200);
      expect(serverPoll.body.request).toMatchObject({ endpoint: '/api/server-only' });
    });

    test('should not hand out a request again while the plugin is still running it', async () => {
      await request(app).post('/ready').send({ instanceId: 'edit-1', role: 'edit' }).expect(200);
      app.setMCPServerActive(true);

      const running = bridge.sendRequest('/api/execute-luau', { code: 'task.wait(5)' });

      const firstPoll = await request(app).get('/poll').query({ instanceId: 'edit-1' }).expect(200);
      expect(firstPoll.body.request).toMatchObject({ endpoint: '/api/execute-luau' });

      const secondPoll = await request(app).get('/poll').query({ instanceId: 'edit-1' }).expect(200);
      expect(secondPoll.body.request).toBeNull();

      await request(app).post('/response').send({ requestId: firstPoll.body.requestId, response: { success: true } }).expect(200);
      await expect(running).resolves.toEqual({ success: true });
    });

    test('should not hand edit requests to an unregistered instance', async () => {
      app.setMCPServerActive(true);

      const toEdit = bridge.sendRequest('/api/test', {});
      toEdit.catch(() => {});

      const response = await request(app).get('/poll').query({ instanceId: 'unknown-1' }).expect(200);

      expect(response.body).toMatchObject({ request: null, needsReady: true, mcpConnected: true });
      expect(bridge.getPendingRequest('edit')).toBeTruthy();
    });

    test('should return null request when no pending requests', async () => {
      await request(app).post('/ready').send({ instanceId: 'test-1', role: 'edit' }).expect(200);
      app.setMCPServerActive(true);

      const response = await request(app)
        .get('/poll')
        .expect(200);

      expect(response.body).toMatchObject({
        request: null,
        mcpConnected: true,
        pluginConnected: true
      });
    });
  });

  describe('Starting a playtest', () => {
    test('rejects numPlayers outside 1-8 or with run mode, before contacting Studio', async () => {
      await expect(tools.startPlaytest('play', 0)).rejects.toThrow('numPlayers must be a whole number from 1 to 8');
      await expect(tools.startPlaytest('play', 9)).rejects.toThrow('numPlayers must be a whole number from 1 to 8');
      await expect(tools.startPlaytest('play', 2.5)).rejects.toThrow('numPlayers must be a whole number from 1 to 8');
      await expect(tools.startPlaytest('run', 2)).rejects.toThrow('run mode has no players');
      expect(bridge.getPendingRequest('edit')).toBeNull();
    });

    test('passes numPlayers to the plugin for a multiplayer test', async () => {
      bridge.registerInstance('edit-1', 'edit');
      const starting = tools.startPlaytest('play', 2);
      let pending = bridge.getPendingRequest('edit');
      for (let i = 0; i < 50 && !pending; i++) {
        await new Promise(r => setTimeout(r, 5));
        pending = bridge.getPendingRequest('edit');
      }
      expect(pending?.request).toMatchObject({ endpoint: '/api/start-playtest', data: { mode: 'play', numPlayers: 2 } });
      bridge.resolveRequest(pending!.requestId, { success: true, message: 'Multiplayer test started: 1 server + 2 client player(s).' });
      await expect(starting).resolves.toBeTruthy();
    });
  });

  describe('Stopping a playtest', () => {
    const answer = async (role: string, response: any) => {
      for (let i = 0; i < 50; i++) {
        const pending = bridge.getPendingRequest(role);
        if (pending) {
          bridge.resolveRequest(pending.requestId, response);
          return pending.request.endpoint;
        }
        await new Promise(r => setTimeout(r, 5));
      }
      throw new Error(`no request reached ${role}`);
    };

    test('asks the playtest server copy to end the test', async () => {
      bridge.registerInstance('edit-1', 'edit');
      bridge.registerInstance('server-1', 'server');

      const stopping = tools.stopPlaytest();
      expect(await answer('edit', { success: true, output: [], message: 'Playtest stop signal sent.' })).toBe('/api/stop-playtest');
      const gameLine = { message: 'game warning', messageType: 'Enum.MessageType.MessageWarning', timestamp: 1 };
      expect(await answer('server', { entries: [gameLine], count: 1, totalAvailable: 1 })).toBe('/api/get-output-log');
      expect(await answer('server', { success: true, message: 'Playtest stopped via StudioTestService.' })).toBe('/api/stop-playtest');
      expect(await answer('edit', { isRunning: false, output: [] })).toBe('/api/get-playtest-output');

      const result = JSON.parse((await stopping).content[0].text);
      expect(result).toMatchObject({
        success: true,
        endedBy: 'server',
        serverResult: 'Playtest stopped via StudioTestService.',
        serverOutput: [gameLine],
        stopped: true,
      });
    });

    test('waits until Studio has finished ending the test', async () => {
      bridge.registerInstance('edit-1', 'edit');
      bridge.registerInstance('server-1', 'server');

      const stopping = tools.stopPlaytest();
      await answer('edit', { success: true, output: [], message: 'Playtest stop signal sent.' });
      await answer('server', { entries: [], count: 0, totalAvailable: 0 });
      await answer('server', { success: true, message: 'Playtest stopped via StudioTestService.' });
      // still tearing down on the first ask, over on the second
      expect(await answer('edit', { isRunning: true, output: [] })).toBe('/api/get-playtest-output');
      expect(await answer('edit', { isRunning: false, output: [] })).toBe('/api/get-playtest-output');

      const result = JSON.parse((await stopping).content[0].text);
      expect(result.stopped).toBe(true);
    });

    test('only sends the signal when no server copy is connected', async () => {
      bridge.registerInstance('edit-1', 'edit');

      const stopping = tools.stopPlaytest();
      await answer('edit', { success: true, output: [], message: 'Playtest stop signal sent.' });
      await answer('edit', { isRunning: false, output: [] });

      const result = JSON.parse((await stopping).content[0].text);
      expect(result.endedBy).toBeUndefined();
      expect(bridge.getPendingRequest('server')).toBeNull();
    });
  });

  describe('Response Handling', () => {
    test('should handle successful response', async () => {
      const responseData = { result: 'success' };

      const requestPromise = bridge.sendRequest('/api/test', {});
      const pendingRequest = bridge.getPendingRequest();

      const response = await request(app)
        .post('/response')
        .send({
          requestId: pendingRequest!.requestId,
          response: responseData
        })
        .expect(200);

      expect(response.body).toEqual({ success: true });

      const result = await requestPromise;
      expect(result).toEqual(responseData);
    });

    test('should handle error response', async () => {
      const error = 'Test error message';

      const requestPromise = bridge.sendRequest('/api/test', {});
      requestPromise.catch(() => {});
      const pendingRequest = bridge.getPendingRequest();

      const response = await request(app)
        .post('/response')
        .send({
          requestId: pendingRequest!.requestId,
          error: error
        })
        .expect(200);

      expect(response.body).toEqual({ success: true });

      await expect(requestPromise).rejects.toEqual(error);
    });
  });

  describe('MCP Server State Management', () => {
    test('should track MCP server activity', async () => {
      app.setMCPServerActive(true);
      expect(app.isMCPServerActive()).toBe(true);

      app.trackMCPActivity();

      expect(app.isMCPServerActive()).toBe(true);
    });

    test('should timeout MCP server after inactivity', async () => {
      app.setMCPServerActive(true);
      expect(app.isMCPServerActive()).toBe(true);

      const originalDateNow = Date.now;
      Date.now = jest.fn(() => originalDateNow() + 31000);

      expect(app.isMCPServerActive()).toBe(false);

      Date.now = originalDateNow;
    });
  });

  describe('Status Endpoint', () => {
    test('should return current status', async () => {
      await request(app).post('/ready').send({ instanceId: 'test-1', role: 'edit' }).expect(200);
      app.setMCPServerActive(true);

      const response = await request(app)
        .get('/status')
        .expect(200);

      expect(response.body).toMatchObject({
        pluginConnected: true,
        mcpServerActive: true
      });
      expect(response.body.lastMCPActivity).toBeGreaterThan(0);
      expect(response.body.uptime).toBeGreaterThan(0);
    });
  });
});
