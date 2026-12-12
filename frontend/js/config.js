/**
 * Cloud Health Monitor — Runtime Backend Configuration & Presets
 * 
 * Supports three primary backend configurations:
 * 1. PRODUCTION: https://cloud-health-monitor-backend.onrender.com
 * 2. LOCAL:      http://localhost:8081
 * 3. CUSTOM:     User-specified Spring Boot endpoint
 * 
 * Includes self-healing sanitization to prevent monitored target URLs
 * (e.g. google.com, github.com) from being mistakenly configured as the API base URL.
 */

(function () {
  'use strict';

  const ENV_URL = (
    (window.__CHM_ENV__ && (window.__CHM_ENV__.VITE_API_BASE_URL || window.__CHM_ENV__.REACT_APP_API_BASE_URL)) ||
    ''
  ).trim().replace(/\/+$/, '');

  const PRODUCTION_BACKEND = ENV_URL || 'https://cloud-health-monitor-backend.onrender.com';
  const LOCAL_BACKEND = 'http://localhost:8081';

  const hostname = window.location.hostname || '';
  const isLocalhost = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';

  // Known target domains that must NEVER be treated as backend API servers
  const TARGET_DOMAINS_BLACKLIST = [
    'google.com', 'www.google.com', 'google.co.in',
    'github.com', 'www.github.com',
    'amazon.com', 'amazon.in', 'www.amazon.com', 'www.amazon.in',
    'microsoft.com', 'apple.com', 'example.com', 'yahoo.com', 'bing.com'
  ];

  function sanitizeStoredBackendUrl() {
    try {
      const stored = localStorage.getItem('CHM_API_BASE_URL');
      const preset = localStorage.getItem('CHM_BACKEND_PRESET');
      if (stored) {
        const lower = stored.toLowerCase();
        const isBlacklisted = TARGET_DOMAINS_BLACKLIST.some(domain => lower.includes(domain));
        const isDeprecatedRender = lower.includes('cloud-health-monitor-devops.onrender.com');
        if (isBlacklisted || isDeprecatedRender) {
          console.warn('[CHM] Self-healing: removing stale/invalid backend API URL:', stored);
          localStorage.removeItem('CHM_API_BASE_URL');
          localStorage.removeItem('CHM_BACKEND_PRESET');
        }
      } else if (preset === 'CUSTOM') {
        localStorage.removeItem('CHM_BACKEND_PRESET');
      }
      if (!isLocalhost) {
        const curPreset = localStorage.getItem('CHM_BACKEND_PRESET');
        const curUrl = (localStorage.getItem('CHM_API_BASE_URL') || '').toLowerCase();
        if (curPreset === 'LOCAL' || curUrl.includes('localhost') || curUrl.includes('127.0.0.1')) {
          console.warn('[CHM] Clearing localhost configuration on deployed origin:', hostname);
          localStorage.removeItem('CHM_BACKEND_PRESET');
          localStorage.removeItem('CHM_API_BASE_URL');
        }
      }
    } catch (e) {
      // Storage unavailable
    }
  }

  // Run cleanup before initialization
  sanitizeStoredBackendUrl();

  window.CHM_CONFIG = {
    PRODUCTION_BACKEND,
    LOCAL_BACKEND,
    isLocalhost,
    defaultBackend: isLocalhost ? LOCAL_BACKEND : PRODUCTION_BACKEND
  };

  if (!window.__API_BASE_URL__) {
    window.__API_BASE_URL__ = window.CHM_CONFIG.defaultBackend;
  }
})();
