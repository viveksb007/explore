(() => {
  'use strict';

  // Skip local previews; allow GitHub Pages and custom domains.
  const hostname = window.location.hostname;
  if (hostname === 'localhost' || hostname.endsWith('.localhost') ||
      hostname === '127.0.0.1' || hostname === '[::1]' ||
      window.location.protocol === 'file:') return;

  const measurementId = 'G-MDHYNBH6MS';
  window.dataLayer = window.dataLayer || [];
  window.gtag = window.gtag || function () {
    window.dataLayer.push(arguments);
  };

  window.gtag('js', new Date());
  window.gtag('config', measurementId);

  const script = document.createElement('script');
  script.async = true;
  script.src = `https://www.googletagmanager.com/gtag/js?id=${measurementId}`;
  document.head.appendChild(script);
})();
