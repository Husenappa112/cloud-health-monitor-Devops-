/**
 * Cloud Health Monitor — Resilient Observability API Client
 * 
 * Features:
 * - Robust preset management (PRODUCTION, LOCAL, CUSTOM)
 * - Self-healing domain sanitization (prevents monitored URLs from being used as backend)
 * - Finite state machine: CONNECTED, CONNECTING, RECONNECTING, DISCONNECTED
 * - Bounded exponential backoff retry for Render cold starts
 * - Safe JSON parsing with MIME-type pre-validation to eliminate SyntaxErrors
 * - Unified endpoints for Monitors, Incidents, Alerts, Visualizations, Dashboards, and Telemetry
 */

(function (window) {
  'use strict';

  const TARGET_BLACKLIST = [
    'google.com', 'google.co.in', 'github.com', 'amazon.com', 'amazon.in',
    'microsoft.com', 'apple.com', 'example.com', 'yahoo.com', 'bing.com'
  ];

  class ApiClient {
    constructor() {
      this.timeoutMs = 65000; // Accommodate Render free-tier cold-start (~30-55s)
      this.connectionState = 'DISCONNECTED'; // CONNECTED, CONNECTING, RECONNECTING, DISCONNECTED
      this.onConnectionStateChange = null;
      this.retryAttempts = 0;
      this.maxRetryAttempts = 5;
      this.retryTimer = null;
      this.lastFailureAt = 0;
      this.activeBackendPreset = this.getStoredPreset();
    }

    isLocalEnvironment() {
      const h = window.location.hostname || '';
      return h === 'localhost' || h === '127.0.0.1' || h === '[::1]';
    }

    getStoredPreset() {
      try {
        const stored = localStorage.getItem('CHM_BACKEND_PRESET');
        if (stored && ['PRODUCTION', 'LOCAL', 'CUSTOM'].includes(stored)) {
          if (!this.isLocalEnvironment() && stored === 'LOCAL') {
            return 'PRODUCTION';
          }
          return stored;
        }
      } catch (e) {}
      return this.isLocalEnvironment() ? 'LOCAL' : 'PRODUCTION';
    }

    setPreset(preset, customUrl = '') {
      try {
        if (preset === 'PRODUCTION') {
          localStorage.setItem('CHM_BACKEND_PRESET', 'PRODUCTION');
          localStorage.removeItem('CHM_API_BASE_URL');
          this.activeBackendPreset = 'PRODUCTION';
        } else if (preset === 'LOCAL') {
          if (!this.isLocalEnvironment()) {
            throw new Error('Localhost (8081) cannot be used from the deployed site because localhost refers to the visitor machine.');
          }
          localStorage.setItem('CHM_BACKEND_PRESET', 'LOCAL');
          localStorage.removeItem('CHM_API_BASE_URL');
          this.activeBackendPreset = 'LOCAL';
        } else if (preset === 'CUSTOM') {
          const validated = this.validateBackendUrl(customUrl);
          localStorage.setItem('CHM_BACKEND_PRESET', 'CUSTOM');
          localStorage.setItem('CHM_API_BASE_URL', validated);
          this.activeBackendPreset = 'CUSTOM';
        }
      } catch (e) {
        console.error('Configuration error:', e);
        throw e;
      }
      this.resetRetry();
      this.setConnectionState('CONNECTING', 'Switching backend endpoint...');
    }

    validateBackendUrl(url) {
      if (!url || typeof url !== 'string' || url.trim() === '') {
        throw new Error('Backend URL cannot be empty');
      }
      let cleaned = url.trim().replace(/\/+$/, '');
      if (!cleaned.toLowerCase().startsWith('http://') && !cleaned.toLowerCase().startsWith('https://')) {
        cleaned = 'https://' + cleaned;
      }
      let parsed;
      try {
        parsed = new URL(cleaned);
      } catch (_) {
        throw new Error('Please enter a valid HTTP or HTTPS URL (e.g. https://cloud-health-monitor-backend.onrender.com).');
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('Only HTTP and HTTPS backend URLs are supported.');
      }
      if (!this.isLocalEnvironment() && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1')) {
        throw new Error('Cannot configure localhost as the backend URL on a deployed site. Use your Render HTTPS URL.');
      }
      const lower = parsed.hostname.toLowerCase();
      for (const domain of TARGET_BLACKLIST) {
        if (lower === domain || lower.endsWith('.' + domain)) {
          throw new Error(`"${domain}" is a monitored website target, NOT a Cloud Health Monitor backend API server! To monitor this site, use "+ Add Monitor".`);
        }
      }
      return parsed.origin + parsed.pathname.replace(/\/+$/, '');
    }

    getBaseUrl() {
      const preset = this.getStoredPreset();
      if (preset === 'PRODUCTION') {
        return (window.CHM_CONFIG && window.CHM_CONFIG.PRODUCTION_BACKEND) || 'https://cloud-health-monitor-backend.onrender.com';
      }
      if (preset === 'LOCAL') {
        return (window.CHM_CONFIG && window.CHM_CONFIG.LOCAL_BACKEND) || 'http://localhost:8081';
      }

      // CUSTOM preset
      try {
        const custom = localStorage.getItem('CHM_API_BASE_URL');
        if (custom && custom.trim() !== '') {
          // Check for accidental blacklisted target
          const lower = custom.toLowerCase();
          if (TARGET_BLACKLIST.some(d => lower.includes(d))) {
            localStorage.removeItem('CHM_API_BASE_URL');
            localStorage.setItem('CHM_BACKEND_PRESET', 'PRODUCTION');
            return 'https://cloud-health-monitor-backend.onrender.com';
          }
          return custom.trim().replace(/\/+$/, '');
        }
      } catch (e) {}

      return (window.CHM_CONFIG && window.CHM_CONFIG.defaultBackend) || '';
    }

    buildUrl(endpoint) {
      const base = this.getBaseUrl();
      const cleanEndpoint = endpoint.startsWith('/') ? endpoint : '/' + endpoint;
      return base ? `${base}${cleanEndpoint}` : cleanEndpoint;
    }

    setConnectionState(state, details = '') {
      this.connectionState = state;
      if (typeof this.onConnectionStateChange === 'function') {
        this.onConnectionStateChange(state, details, this.getBaseUrl());
      }
    }

    resetRetry() {
      this.retryAttempts = 0;
      if (this.retryTimer) {
        clearTimeout(this.retryTimer);
        this.retryTimer = null;
      }
    }

    /**
     * Build clean query string, omitting null/undefined/empty values
     * so Spring Boot @RequestParam(required = false) never receives "null".
     */
    buildQueryString(params = {}) {
      const sp = new URLSearchParams();
      Object.entries(params).forEach(([k, v]) => {
        if (v !== null && v !== undefined && v !== '') {
          sp.append(k, String(v));
        }
      });
      return sp.toString();
    }

    /**
     * Resilient fetch wrapper with MIME-type pre-validation and cold-start backoff.
     */
    async request(endpoint, options = {}) {
      const url = this.buildUrl(endpoint);
      if (this.connectionState === 'DISCONNECTED' && this.retryAttempts === 0) {
        this.setConnectionState('CONNECTING', `Connecting to ${this.getBaseUrl()}...`);
      }
      const controller = new AbortController();
      const reqTimeout = options.timeoutMs || this.timeoutMs;
      const timeoutId = setTimeout(() => controller.abort(), reqTimeout);
      const warmupTimer = setTimeout(() => {
        if (this.getStoredPreset() === 'PRODUCTION') {
          this.setConnectionState('RECONNECTING', 'Backend is waking up from Render free-tier sleep (typically 30–50s)...');
        }
      }, 4500);

      const headers = Object.assign({
        'Accept': 'application/json',
      }, options.headers || {});

      if (options.body && typeof options.body === 'object' && !(options.body instanceof FormData)) {
        headers['Content-Type'] = 'application/json';
        options.body = JSON.stringify(options.body);
      }

      const fetchOptions = Object.assign({}, options, {
        headers,
        signal: controller.signal
      });

      let response;
      try {
        response = await fetch(url, fetchOptions);
      } catch (err) {
        clearTimeout(timeoutId);
        clearTimeout(warmupTimer);
        if (err.name === 'AbortError') {
          this.handleConnectionFailure(`Request timed out after ${reqTimeout / 1000}s. Backend might be starting up from cold start.`);
          throw new Error(`Request timeout: Backend at ${this.getBaseUrl()} took longer than ${reqTimeout / 1000}s to respond.`);
        }

        // If running on a deployed host and accidentally pointing to unreachable localhost, recover to Render PRODUCTION
        if (!this.isLocalEnvironment() && this.getBaseUrl().includes('localhost') && !options._isProdRecovery) {
          this.setPreset('PRODUCTION');
          return this.request(endpoint, Object.assign({}, options, { _isProdRecovery: true }));
        }

        const helpfulMsg = `Backend unreachable at ${url} (${err.message}). Verify the Render service is deployed and running, or configure your backend URL in Settings.`;
        this.handleConnectionFailure(helpfulMsg);
        throw new Error(helpfulMsg);
      } finally {
        clearTimeout(timeoutId);
        clearTimeout(warmupTimer);
      }

      const contentType = response.headers.get('content-type') || '';
      const isJson = contentType.includes('application/json');

      if (!response.ok) {
        let errorMsg = `HTTP ${response.status} ${response.statusText}`;
        if (isJson) {
          try {
            const errObj = await response.json();
            errorMsg = errObj.message || errObj.error || JSON.stringify(errObj);
          } catch (_) {}
        } else {
          try {
            const raw = await response.text();
            if (response.status === 502 || response.status === 503 || response.status === 504 ||
                raw.includes('starting') || raw.includes('Render') || raw.includes('no-server')) {
              this.handleConnectionFailure('Backend is spinning up (Render free tier cold start).');
              errorMsg = 'Backend is waking up (cold start). Please allow 30-45 seconds for initialization.';
            } else {
              errorMsg = raw.slice(0, 160) || errorMsg;
            }
          } catch (_) {}
        }

        const httpErr = new Error(errorMsg);
        httpErr.status = response.status;
        throw httpErr;
      }

      // Successful HTTP 2xx
      if (!isJson) {
        const text = await response.text();
        if (text.trim().startsWith('<')) {
          this.handleConnectionFailure('Received HTML instead of JSON — proxy gateway might be initializing.');
          throw new Error('Received unexpected HTML response from backend.');
        }
        try {
          const parsed = JSON.parse(text);
          this.handleConnectionSuccess();
          return parsed;
        } catch (e) {
          throw new Error(`Invalid JSON received: ${text.slice(0, 80)}`);
        }
      }

      const data = await response.json();
      this.handleConnectionSuccess();
      return data;
    }

    handleConnectionSuccess() {
      this.resetRetry();
      if (this.connectionState !== 'CONNECTED') {
        this.setConnectionState('CONNECTED', 'Backend online and responding');
      }
    }

    handleConnectionFailure(reason) {
      const now = Date.now();
      if (now - this.lastFailureAt < 3000) {
        return; // Debounce burst failures from parallel Promise.allSettled requests
      }
      this.lastFailureAt = now;
      this.retryAttempts++;
      if (this.retryAttempts <= this.maxRetryAttempts) {
        const delay = Math.min(30000, Math.pow(2, this.retryAttempts) * 1000); // 2s, 4s, 8s, 16s, 30s
        this.setConnectionState('RECONNECTING', `${reason} Auto-retrying in ${delay / 1000}s (Attempt ${this.retryAttempts}/${this.maxRetryAttempts})...`);
      } else {
        this.setConnectionState('DISCONNECTED', `${reason} Auto-refresh continues probing every 10s, or click Retry Now.`);
      }
    }

    /* ── High-Level API Methods ────────────────────────────────────────── */

    // Health & System
    async ping() {
      try {
        const start = performance.now();
        const res = await this.request('/health', { timeoutMs: 60000 });
        const latency = Math.round(performance.now() - start);
        return { online: true, latency, data: res };
      } catch (err) {
        return { online: false, error: err.message };
      }
    }

    async getSummary() {
      return this.request('/api/dashboard/summary');
    }

    // Monitors CRUD & Lifecycle
    async getMonitors() {
      return this.request('/api/monitors');
    }

    async getMonitor(id) {
      return this.request(`/api/monitors/${id}`);
    }

    async createMonitor(payload) {
      return this.request('/api/monitors', { method: 'POST', body: payload });
    }

    async updateMonitor(id, payload) {
      return this.request(`/api/monitors/${id}`, { method: 'PUT', body: payload });
    }

    async deleteMonitor(id) {
      return this.request(`/api/monitors/${id}`, { method: 'DELETE' });
    }

    async pauseMonitor(id) {
      return this.request(`/api/monitors/${id}/pause`, { method: 'POST' });
    }

    async resumeMonitor(id) {
      return this.request(`/api/monitors/${id}/resume`, { method: 'POST' });
    }

    async triggerCheck(id) {
      return this.request(`/api/monitors/${id}/check`, { method: 'POST' });
    }

    // Incidents Management
    async getIncidents(status = '') {
      const q = status ? `?status=${encodeURIComponent(status)}` : '';
      return this.request(`/api/incidents${q}`);
    }

    async getIncident(id) {
      return this.request(`/api/incidents/${id}`);
    }

    async acknowledgeIncident(id, note) {
      return this.request(`/api/incidents/${id}/acknowledge`, {
        method: 'POST',
        body: { note: note || 'Acknowledged by operator' }
      });
    }

    async resolveIncident(id, note) {
      return this.request(`/api/incidents/${id}/resolve`, {
        method: 'POST',
        body: { note: note || 'Resolved by operator' }
      });
    }

    async reopenIncident(id, note) {
      return this.request(`/api/incidents/${id}/reopen`, {
        method: 'POST',
        body: { note: note || 'Reopened by operator' }
      });
    }

    // Alerts Management
    async getAlerts() {
      return this.request('/api/alerts');
    }

    async getAlertRules() {
      return this.request('/api/alerts/rules');
    }

    async createAlertRule(rule) {
      return this.request('/api/alerts/rules', { method: 'POST', body: rule });
    }

    async updateAlertRule(id, rule) {
      return this.request(`/api/alerts/rules/${id}`, { method: 'PUT', body: rule });
    }

    async deleteAlertRule(id) {
      return this.request(`/api/alerts/rules/${id}`, { method: 'DELETE' });
    }

    async getAlertHistory() {
      return this.request('/api/alerts/history');
    }

    // Visualization Studio & Dashboards
    async getVisualizationTypes() {
      return this.request('/api/visualizations/types');
    }

    async getVisualizationMetrics() {
      return this.request('/api/visualizations/metrics');
    }

    async getSavedVisualizations() {
      return this.request('/api/visualizations');
    }

    async createVisualization(config) {
      return this.request('/api/visualizations', { method: 'POST', body: config });
    }

    async updateVisualization(id, config) {
      return this.request(`/api/visualizations/${id}`, { method: 'PUT', body: config });
    }

    async deleteVisualization(id) {
      return this.request(`/api/visualizations/${id}`, { method: 'DELETE' });
    }

    async getDashboards() {
      return this.request('/api/dashboards');
    }

    async getDashboard(id) {
      return this.request(`/api/dashboards/${id}`);
    }

    async createDashboard(dashboard) {
      return this.request('/api/dashboards', { method: 'POST', body: dashboard });
    }

    async updateDashboard(id, dashboard) {
      return this.request(`/api/dashboards/${id}`, { method: 'PUT', body: dashboard });
    }

    async deleteDashboard(id) {
      return this.request(`/api/dashboards/${id}`, { method: 'DELETE' });
    }

    // Analytics & Telemetry Queries
    async getAnalyticsTimeseries(params = {}) {
      const qs = this.buildQueryString(params);
      return this.request(`/api/analytics/timeseries${qs ? '?' + qs : ''}`);
    }

    async getAnalyticsDistribution(params = {}) {
      const qs = this.buildQueryString(params);
      return this.request(`/api/analytics/distribution${qs ? '?' + qs : ''}`);
    }

    async getAnalyticsHeatmap(params = {}) {
      const qs = this.buildQueryString(params);
      return this.request(`/api/analytics/heatmap${qs ? '?' + qs : ''}`);
    }

    async getAnalyticsTimeline(params = {}) {
      const qs = this.buildQueryString(params);
      return this.request(`/api/analytics/timeline${qs ? '?' + qs : ''}`);
    }

    async getHttpInsights() {
      return this.request('/api/dashboard/http-insights');
    }

    async getInfrastructure() {
      return this.request('/api/dashboard/infrastructure');
    }

    async getSecurity() {
      return this.request('/api/dashboard/security');
    }

    async getEvents(limit = 50) {
      return this.request(`/api/dashboard/events?limit=${limit}`);
    }
  }

  window.apiClient = new ApiClient();

})(window);
