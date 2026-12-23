(function () {
  "use strict";

  // A password-reset link can land on any page (Supabase falls back to the
  // site URL when the reset page isn't on its redirect allow-list). Send it
  // to the page that can actually finish the reset.
  if (/(^|[#&])type=recovery(&|$)/.test(location.hash.slice(1)) && !/\/reset-password\.html$/.test(location.pathname)) {
    location.replace("/reset-password.html" + location.hash);
    return;
  }

  // Group links: ipfxcapital.com/?src=tg-propfirms tells the team which Telegram group (or other place) someone came from.
  // Nothing is saved on the device: the tag rides along in the address as the visitor moves between pages (links on the
  // page get it when clicked), and the sign-up form saves it with the new account as signup_source.
  var SRC = "";
  try {
    SRC = (new URLSearchParams(location.search).get("src") || "").toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{1,39}$/.test(SRC)) SRC = "";
  } catch (_) { SRC = ""; }
  window.IPFX_SRC = SRC;
  window.ipfxWithSrc = function (url) {
    if (!SRC) return url;
    try {
      var u = new URL(url, location.href);
      if (u.origin !== location.origin || u.searchParams.has("src")) return url;
      u.searchParams.set("src", SRC);
      return u.pathname + u.search + u.hash;
    } catch (_) { return url; }
  };
  if (SRC) {
    document.addEventListener("click", function (event) {
      var a = event.target && event.target.closest ? event.target.closest("a[href]") : null;
      if (!a || /^(mailto:|tel:|javascript:|#)/i.test(a.getAttribute("href") || "")) return;
      var next = window.ipfxWithSrc(a.href);
      if (next !== a.href) a.setAttribute("href", next);
    }, true);
  }

  // Arrival counter: one note when someone arrives from outside the site (for example from a TikTok video), so the team
  // can see which posts bring people in. No cookies, nothing saved on this device, no personal data: the server keeps
  // hourly totals only (hub/visits.mjs).
  try {
    var ref = document.referrer || "";
    if (location.hostname === "ipfxcapital.com" || location.hostname === "www.ipfxcapital.com") {
      if (!/^https?:\/\/(www\.)?ipfxcapital\.com\//.test(ref) && !/\/(admin|dashboard|trading|referral-dashboard-component)\.html$/.test(location.pathname)) {
        var tt = /musical_ly|bytedancewebview|trill_|tiktok/i.test(navigator.userAgent) || /tiktok\.com/i.test(ref) || /[?&]utm_source=tiktok/i.test(location.search);
        var note = JSON.stringify({ t: tt ? 1 : 0, s: /\/signup\.html$/.test(location.pathname) ? 1 : 0, g: SRC });
        if (!(navigator.sendBeacon && navigator.sendBeacon("https://hub.ipfxcapital.com/v", new Blob([note], { type: "text/plain" })))) {
          fetch("https://hub.ipfxcapital.com/v", { method: "POST", body: note, keepalive: true, mode: "no-cors" }).catch(function () {});
        }
      }
    }
  } catch (_) {}

  var CONSENT_KEY = "ipfx_cookie_consent_v1";
  var main = document.querySelector("main, [role='main']");
  function resolveMain() {
    if (main) return main;
    var heading = document.querySelector("h1");
    main = heading && (heading.closest(".page-container, .content-wrapper, .wrap, .container, .hero") || heading.parentElement);
    if (main) main.setAttribute("role", "main");
    return main;
  }

  function addSkipLink() {
    main = resolveMain();
    if (!main || document.querySelector(".ipfx-skip-link")) return;
    if (!main.id) main.id = "main-content";
    var link = document.createElement("a");
    link.className = "ipfx-skip-link";
    link.href = "#" + main.id;
    link.textContent = "Skip to main content";
    document.body.insertBefore(link, document.body.firstChild);
  }

  function addFeedbackShortcut() {
    if (window.top !== window.self || document.querySelector("#ipfxFeedbackShortcut")) return;
    if (/^\/(?:admin|team-[^/]+|dashboard|trading|feedback)\.html$/.test(location.pathname)) return;
    var link = document.createElement("a");
    link.id = "ipfxFeedbackShortcut";
    link.className = "ipfx-feedback-shortcut";
    var source = location.pathname === "/dashboard.html" ? "dashboard" :
      location.pathname === "/trading.html" ? "trading" :
      (location.pathname === "/" || location.pathname === "/index.html") ? "home" : null;
    link.href = "/feedback.html" + (source ? "?from=" + source : "");
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.title = "Send feedback (opens in a new tab)";
    link.setAttribute("aria-label", link.title);
    link.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M12 20H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7"/><path d="m16 3 5 5-9 9-5 1 1-5z"/></svg><span>Feedback</span>';
    document.body.appendChild(link);
  }

  function hardenLinks() {
    document.querySelectorAll('a[target="_blank"]').forEach(function (link) {
      var rel = new Set((link.getAttribute("rel") || "").split(/\s+/).filter(Boolean));
      rel.add("noopener");
      rel.add("noreferrer");
      link.setAttribute("rel", Array.from(rel).join(" "));
    });
  }

  function improveMedia() {
    document.querySelectorAll("img").forEach(function (image, index) {
      image.decoding = "async";
      if (index > 1 && !image.hasAttribute("loading")) image.loading = "lazy";
    });
  }

  function improveFaq() {
    document.querySelectorAll(".faq-question, .faq-q").forEach(function (control, index) {
      if (control.tagName !== "BUTTON") {
        control.setAttribute("role", "button");
        control.setAttribute("tabindex", "0");
      }
      var item = control.closest(".faq-item, .faq-item-minimal");
      var answer = item && item.querySelector(".faq-answer, .faq-a");
      if (!answer) return;
      if (!answer.id) answer.id = "faq-answer-" + index;
      control.setAttribute("aria-controls", answer.id);
      var expanded = item.classList.contains("open") || item.classList.contains("active");
      control.setAttribute("aria-expanded", String(expanded));
      var sync = function () {
        requestAnimationFrame(function () {
          var isOpen = item.classList.contains("open") || item.classList.contains("active") ||
            control.classList.contains("open");
          control.setAttribute("aria-expanded", String(isOpen));
        });
      };
      control.addEventListener("click", sync);
      if (control.tagName !== "BUTTON") {
        control.addEventListener("keydown", function (event) {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            control.click();
          }
        });
      }
    });
  }

  function enableShare() {
    document.querySelectorAll("[data-ipfx-share]").forEach(function (button) {
      button.addEventListener("click", function () {
        var data = { title: document.title, text: document.querySelector('meta[name="description"]')?.content || "", url: location.href };
        if (navigator.share) {
          navigator.share(data).catch(function () {});
        } else {
          var copied = navigator.clipboard && window.isSecureContext
            ? navigator.clipboard.writeText(location.href)
            : Promise.reject(new Error("Clipboard unavailable"));
          copied.then(function () {
            var original = button.textContent;
            button.textContent = "Link copied";
            button.setAttribute("aria-live", "polite");
            setTimeout(function () { button.textContent = original; }, 1800);
          }).catch(function () {
            window.prompt("Copy this page link", location.href);
          });
        }
      });
    });
  }

  function loadAnalytics() {
    if (document.querySelector("script[data-ipfx-analytics]")) return;
    var config = window.IPFX_ANALYTICS;
    if (!config || !config.src || !config.domain) return;
    var script = document.createElement("script");
    script.defer = true;
    script.src = config.src;
    script.dataset.domain = config.domain;
    script.dataset.ipfxAnalytics = "true";
    document.head.appendChild(script);
  }

  function saveConsent(value) {
    try { localStorage.setItem(CONSENT_KEY, JSON.stringify({
      essential: true,
      analytics: value === "analytics",
      decidedAt: new Date().toISOString(),
      version: 1
    })); } catch (_) { /* The current-page choice still applies when storage is unavailable. */ }
    if (value === "analytics") loadAnalytics();
    panel.hidden = true;
    preferences.hidden = false;
    preferences.focus();
    window.dispatchEvent(new CustomEvent("ipfx:consent", { detail: { analytics: value === "analytics" } }));
  }

  var panel = document.createElement("section");
  panel.className = "ipfx-cookie-panel";
  panel.hidden = true;
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-modal", "false");
  panel.setAttribute("aria-labelledby", "ipfx-cookie-title");
  panel.innerHTML =
    '<h2 id="ipfx-cookie-title">Your privacy choices</h2>' +
    '<p>We use essential storage for security and account sessions. Optional analytics only loads after you agree. ' +
    '<a href="/privacy.html#cookies">Read our cookie information</a>.</p>' +
    '<div class="ipfx-cookie-actions">' +
    '<button type="button" data-consent="essential">Essential only</button>' +
    '<button type="button" data-consent="analytics">Accept analytics</button>' +
    '</div>';

  var preferences = document.createElement("button");
  preferences.type = "button";
  preferences.className = "ipfx-cookie-preferences";
  preferences.textContent = "Cookie settings";
  preferences.hidden = true;
  preferences.addEventListener("click", function () {
    panel.hidden = false;
    preferences.hidden = true;
    panel.querySelector("button").focus();
  });

  panel.addEventListener("click", function (event) {
    var button = event.target.closest("[data-consent]");
    if (button) saveConsent(button.dataset.consent);
  });

  document.addEventListener("DOMContentLoaded", function () {
    addSkipLink();
    addFeedbackShortcut();
    hardenLinks();
    improveMedia();
    improveFaq();
    enableShare();
    document.body.appendChild(panel);
    (document.querySelector(".ipfx-launch-footer") || document.body).appendChild(preferences);
    var stored = null;
    try { stored = JSON.parse(localStorage.getItem(CONSENT_KEY)); } catch (_) {}
    if (!stored) {
      panel.hidden = false;
    } else {
      preferences.hidden = false;
      if (stored.analytics) loadAnalytics();
    }
  });
}());
