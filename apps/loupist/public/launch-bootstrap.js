(() => {
  const storageKey = "loupist:theme:v1";
  let preference = "system";

  try {
    const stored = window.localStorage.getItem(storageKey);
    if (stored === "light" || stored === "dark" || stored === "system") {
      preference = stored;
    }
  } catch {
    // Storage can be unavailable in hardened or private webviews.
  }

  // Native startup supplies the current config, including on the first launch
  // after an upgrade. Reloads use the cache maintained by the running renderer.
  const launch = /^#launch=(light|dark|system),(en|ko|system)$/.exec(location.hash);
  if (launch) {
    preference = launch[1];
    try { history.replaceState(history.state, "", location.href.split("#")[0]); } catch { /* Restricted history. */ }
  }
  const resolved =
    preference === "system"
      ? window.matchMedia?.("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light"
      : preference;

  if (launch) document.documentElement.dataset.launchLanguage = launch[2];
  const systemLanguage = navigator.languages.find(lang => /^(en|ko)(-|$)/i.test(lang)) || "en";
  document.documentElement.lang = launch && launch[2] !== "system" ? launch[2] : systemLanguage.slice(0, 2);
  document.documentElement.dataset.themePreference = preference;
  document.documentElement.dataset.theme = resolved;
  document.documentElement.style.colorScheme = resolved;
})();

// Run before the application module, including when its graph fails to load.
(() => {
  let failed = false;
  let timer;
  const korean = () => document.documentElement.lang === "ko";
  const showFailure = () => {
    const launch = document.getElementById("launch");
    if (!launch) return;
    clearTimeout(timer);
    launch.firstElementChild.hidden = true;
    launch.querySelector('[role="status"]').hidden = true;
    const alert = launch.querySelector('[role="alert"]');
    if (korean()) {
      alert.querySelector("p").textContent = "Loupist를 열지 못했습니다";
      alert.querySelector("a").textContent = "앱 새로고침";
    }
    alert.hidden = false;
  };
  const onError = (event) => {
    if (event.target === window || (event.target instanceof HTMLScriptElement && event.target.type === "module")) {
      failed = true;
      showFailure();
    }
  };
  window.addEventListener("error", onError, true);
  document.addEventListener("readystatechange", () => {
    const launch = document.getElementById("launch");
    const root = document.getElementById("root");
    if (!root || !launch) return;
    if (failed) showFailure();
    else {
      timer = setTimeout(() => {
        launch.querySelector('[role="status"]').textContent = korean() ? "Loupist 여는 중" : "Opening Loupist…";
      }, 600);
    }
    const observer = new MutationObserver(() => {
      if (!root.firstElementChild) return;
      clearTimeout(timer);
      window.removeEventListener("error", onError, true);
      performance.mark("loupist-launch-end");
      launch.remove();
      observer.disconnect();
      // Same two controls used by native startup diagnostics. A recovery screen
      // also dismisses the launch mark, but does not earn an interactive time.
      if (root.querySelector("[data-testid=loupist-header-selector], main[data-onboarding] h1")) {
        performance.mark("loupist-first-interactive");
      }
    });
    observer.observe(root, { childList: true });
  }, { once: true });
})();
