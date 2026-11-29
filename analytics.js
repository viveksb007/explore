(() => {
  'use strict';

  // Keep local previews and other hosts out of production analytics.
  if (window.location.hostname !== 'viveksb007.github.io') return;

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
