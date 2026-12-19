/* Shared Shell: Atomic Theme Switcher, Unified Brand Logos & Dynamic Pricing Sync */
(function () {
    function applyThemeUi(theme) {
        var cleanTheme = theme === 'light' ? 'light' : 'dark';
        var isLight = cleanTheme === 'light';
        document.documentElement.setAttribute('data-theme', cleanTheme);
        document.documentElement.classList.toggle('theme-light', isLight);
        if (document.body) {
            document.body.setAttribute('data-theme', cleanTheme);
            document.body.classList.toggle('theme-light', isLight);
        }
        var icon = isLight ? '🌙' : '☀️';
        var title = 'Switch to ' + (isLight ? 'Dark' : 'Light') + ' Mode';
        var b1 = document.getElementById('theme-toggle');
        var b2 = document.getElementById('sticky-theme-toggle');
        if (b1) { b1.textContent = icon; b1.title = title; }
        if (b2) { b2.textContent = icon; b2.title = title; }
        var meta = document.querySelector('meta[name="theme-color"]');
        if (meta) meta.setAttribute('content', isLight ? '#ffffff' : '#080b12');
    }

    window.applyTheme = applyThemeUi;

    window.toggleTheme = function () {
        var current = document.documentElement.getAttribute('data-theme') ||
            localStorage.getItem('norra_theme') ||
            'dark';
        var next = current === 'dark' ? 'light' : 'dark';
        document.documentElement.classList.add('no-theme-transition');
        applyThemeUi(next);
        void document.documentElement.offsetHeight;
        try {
            localStorage.setItem('norra_theme', next);
            localStorage.setItem('theme', next);
        } catch (e) {}
        setTimeout(function () {
            document.documentElement.classList.remove('no-theme-transition');
        }, 40);
    };

    var saved = 'dark';
    try {
        saved = localStorage.getItem('norra_theme') || localStorage.getItem('theme') || 'dark';
    } catch (e) {}
    applyThemeUi(saved);

    function bindThemeButtons() {
        var b1 = document.getElementById('theme-toggle');
        var b2 = document.getElementById('sticky-theme-toggle');
        if (b1) b1.onclick = window.toggleTheme;
        if (b2) b2.onclick = window.toggleTheme;
    }

    function applyBrandingAndPricing(cfg) {
        if (!cfg) return;
        var b = cfg.branding || {};
        // After Mongo URL/user changes, branding can arrive empty — never wipe the shell to a blank legacy look
        var title = b.siteTitle || b.brandName || cfg.siteTitle || 'Scores by Norra AI';
        var headerLogo = b.headerLogoUrl || b.logoUrl || b.siteLogoUrl || '';
        var footerLogo = b.footerLogoUrl || headerLogo || '';
        var favicon = b.faviconUrl || b.appleTouchIconUrl || '';
        try {
            if (headerLogo) localStorage.setItem('norra_header_logo', headerLogo);
            if (footerLogo) localStorage.setItem('norra_footer_logo', footerLogo);
            if (title) localStorage.setItem('norra_site_title', title);
            // Recover logos from last good session if API returned empty (re-pointed DB)
            if (!headerLogo) headerLogo = localStorage.getItem('norra_header_logo') || '';
            if (!footerLogo) footerLogo = localStorage.getItem('norra_footer_logo') || headerLogo || '';
            if (!b.siteTitle && localStorage.getItem('norra_site_title')) title = localStorage.getItem('norra_site_title');
        } catch (e) {}

        var headerLogoImg = document.getElementById('header-logo-img');
        var headerBrandFallback = document.getElementById('header-brand-fallback');
        var headerBrandTitle = document.getElementById('header-brand-title') || document.querySelector('.brand-text strong');
        var headerBallIcon = document.getElementById('header-ball-icon');

        // Never revert an SSR-injected uploaded logo back to legacy text fallback
        var existingHeaderSrc = (headerLogoImg && headerLogoImg.getAttribute('src')) || '';
        if (!headerLogo && existingHeaderSrc) {
            headerLogo = existingHeaderSrc;
        }
        // Uploaded header logo takes over brand text (icon + title)
        if (headerLogo && headerLogoImg) {
            headerLogoImg.onload = function () {
                headerLogoImg.hidden = false;
                headerLogoImg.style.display = 'block';
                if (headerBrandFallback) {
                    headerBrandFallback.style.display = 'none';
                    headerBrandFallback.hidden = true;
                }
            };
            headerLogoImg.onerror = function () {
                headerLogoImg.hidden = true;
                headerLogoImg.style.display = 'none';
                if (headerBrandFallback) {
                    headerBrandFallback.style.display = '';
                    headerBrandFallback.hidden = false;
                }
            };
            headerLogoImg.alt = title || 'Norra Scores';
            if (headerLogoImg.getAttribute('src') !== headerLogo) {
                headerLogoImg.src = headerLogo;
            }
            headerLogoImg.hidden = false;
            headerLogoImg.style.display = 'block';
            if (headerBrandFallback) {
                headerBrandFallback.style.display = 'none';
                headerBrandFallback.hidden = true;
            }
        } else if (headerLogoImg && !existingHeaderSrc) {
            headerLogoImg.hidden = true;
            headerLogoImg.style.display = 'none';
            if (headerBrandFallback) {
                headerBrandFallback.style.display = '';
                headerBrandFallback.hidden = false;
            }
        }

        if (title) {
            if (headerBrandTitle) headerBrandTitle.textContent = title;
            // Document title: keep page suffix if present
            try {
                var base = document.title || '';
                if (/norra|scores/i.test(base) || !base) {
                    var path = (location.pathname || '/').replace(/\/+$/, '') || '/';
                    var pageBit = {
                        '/pricing': 'Pricing',
                        '/docs': 'API Docs',
                        '/account': 'Account',
                        '/admin': 'Admin',
                        '/privacy': 'Privacy',
                        '/terms': 'Terms'
                    }[path];
                    document.title = pageBit ? (title + ' · ' + pageBit) : title;
                }
            } catch (e) {}
            var brandLinks = document.querySelectorAll('a.brand');
            brandLinks.forEach(function (a) {
                a.setAttribute('aria-label', title + ' home');
            });
        }

        var footerLogoImg = document.getElementById('footer-logo-img');
        var footerBrandText = document.getElementById('footer-brand-text');
        if (!footerBrandText && footerLogoImg && footerLogoImg.parentElement) {
            footerBrandText = footerLogoImg.parentElement.querySelector('span');
        }
        var existingFooterSrc = (footerLogoImg && footerLogoImg.getAttribute('src')) || '';
        if (!footerLogo && existingFooterSrc) {
            footerLogo = existingFooterSrc;
        }
        if (footerLogo && footerLogoImg) {
            footerLogoImg.alt = title || 'Norra Scores';
            if (footerLogoImg.getAttribute('src') !== footerLogo) {
                footerLogoImg.src = footerLogo;
            }
            footerLogoImg.hidden = false;
            footerLogoImg.style.display = 'block';
            if (footerBrandText) {
                footerBrandText.style.display = 'none';
                footerBrandText.hidden = true;
            }
        }

        // Favicons + apple-touch across the site
        if (favicon) {
            var selectors = 'link[rel="icon"], link[rel="shortcut icon"], link[rel="apple-touch-icon"], #site-favicon';
            var icons = document.querySelectorAll(selectors);
            if (icons.length) {
                icons.forEach(function (link) {
                    link.removeAttribute('type');
                    link.href = favicon;
                });
            } else {
                var fav = document.createElement('link');
                fav.rel = 'icon';
                fav.href = favicon;
                document.head.appendChild(fav);
            }
            // Ensure apple-touch-icon exists
            if (!document.querySelector('link[rel="apple-touch-icon"]')) {
                var at = document.createElement('link');
                at.rel = 'apple-touch-icon';
                at.href = favicon;
                document.head.appendChild(at);
            }
        }


        // Sync social links if present in footer (and create optional icon buttons if absent on secondary pages)
        if (cfg.socialLinks && typeof cfg.socialLinks === 'object') {
            var socialContainer = document.getElementById('footer-social-links');
            var extraSvgs = {
                facebook: { title: 'Facebook', svg: '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M24 12.073c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.99 4.388 10.954 10.125 11.854v-8.385H7.078v-3.47h3.047V9.43c0-3.007 1.792-4.669 4.533-4.669 1.312 0 2.686.235 2.686.235v2.953H15.83c-1.491 0-1.956.925-1.956 1.874v2.25h3.328l-.532 3.47h-2.796v8.385C19.612 23.027 24 18.062 24 12.073z"/></svg>' },
                instagram: { title: 'Instagram', svg: '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2.163c3.204 0 3.584.012 4.85.07 3.252.148 4.771 1.691 4.919 4.919.058 1.265.069 1.645.069 4.849 0 3.205-.012 3.584-.069 4.849-.149 3.225-1.664 4.771-4.919 4.919-1.266.058-1.644.07-4.85.07-3.204 0-3.584-.012-4.849-.07-3.26-.149-4.771-1.699-4.919-4.92-.058-1.265-.07-1.644-.07-4.849 0-3.204.013-3.583.07-4.849.149-3.227 1.664-4.771 4.919-4.919 1.266-.057 1.645-.069 4.849-.069zm0-2.163c-3.259 0-3.667.014-4.947.072-4.358.2-6.78 2.618-6.98 6.98-.059 1.281-.073 1.689-.073 4.948 0 3.259.014 3.668.072 4.948.2 4.358 2.618 6.78 6.98 6.98 1.281.058 1.689.072 4.948.072 3.259 0 3.668-.014 4.948-.072 4.354-.2 6.782-2.618 6.979-6.98.059-1.28.073-1.689.073-4.948 0-3.259-.014-3.667-.072-4.947-.196-4.354-2.617-6.78-6.979-6.98-1.281-.059-1.69-.073-4.949-.073zm0 5.838c-3.403 0-6.162 2.759-6.162 6.162s2.759 6.163 6.162 6.163 6.162-2.759 6.162-6.163c0-3.403-2.759-6.162-6.162-6.162zm0 10.162c-2.209 0-4-1.79-4-4 0-2.209 1.791-4 4-4s4 1.791 4 4c0 2.21-1.791 4-4 4zm6.406-11.845c-.796 0-1.441.645-1.441 1.44s.645 1.44 1.441 1.44c.795 0 1.439-.645 1.439-1.44s-.644-1.44-1.439-1.44z"/></svg>' },
                youtube: { title: 'YouTube', svg: '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M23.498 6.186a3.016 3.016 0 0 0-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 0 0 .502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 0 0 2.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 0 0 2.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z"/></svg>' },
                linkedin: { title: 'LinkedIn', svg: '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M19 3a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h14m-.5 15.5v-5.3a3.26 3.26 0 0 0-3.26-3.26c-.85 0-1.84.52-2.28 1.3v-1.11h-2.79v8.37h2.79v-4.93c0-.77.62-1.4 1.39-1.4a1.4 1.4 0 0 1 1.4 1.4v4.93h2.75M6.46 10.9v8.37H9.2V10.9H6.46M7.83 6.64a1.66 1.66 0 0 0-1.66 1.66c0 .92.74 1.66 1.66 1.66a1.66 1.66 0 0 0 1.66-1.66c0-.92-.74-1.66-1.66-1.66z"/></svg>' }
            };
            ['twitter', 'telegram', 'discord', 'github', 'facebook', 'instagram', 'youtube', 'linkedin'].forEach(function (key) {
                var url = String(cfg.socialLinks[key] || '').trim();
                var a = document.getElementById('social-link-' + key);
                if (!a && url && socialContainer && extraSvgs[key]) {
                    a = document.createElement('a');
                    a.id = 'social-link-' + key;
                    a.target = '_blank';
                    a.rel = 'noopener noreferrer';
                    a.className = 'social-icon-btn';
                    a.title = extraSvgs[key].title;
                    a.setAttribute('aria-label', extraSvgs[key].title);
                    a.innerHTML = extraSvgs[key].svg;
                    socialContainer.appendChild(a);
                }
                if (!a) return;
                if (url) {
                    a.href = url;
                    a.style.display = 'inline-flex';
                    a.hidden = false;
                } else {
                    // Only show platforms the admin actually configured
                    a.removeAttribute('href');
                    a.style.display = 'none';
                    a.hidden = true;
                }
            });
        }

        // Sync editable Footer Credit, Brand Description, CTA Badge & Page Links from Admin -> Branding
        if (cfg.footerSettings && typeof cfg.footerSettings === 'object') {
            var fs = cfg.footerSettings;
            var esc = function (s) {
                return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
            };
            var safeHref = function (u) {
                var s = String(u || '').trim();
                if (!s) return '#';
                if (s.startsWith('/') || /^https?:\/\//i.test(s) || s.startsWith('mailto:')) return esc(s);
                return '#';
            };
            if (fs.brandDescription) {
                var descEl = document.querySelector('.footer-brand-desc');
                if (descEl) descEl.textContent = fs.brandDescription;
            }
            if (fs.ctaLabel || fs.ctaUrl) {
                var ctaEl = document.querySelector('.footer-norra-badge');
                if (ctaEl) {
                    if (fs.ctaUrl) ctaEl.setAttribute('href', fs.ctaUrl);
                    var span = ctaEl.querySelector('span');
                    if (fs.ctaLabel) {
                        if (span) span.textContent = fs.ctaLabel;
                        else ctaEl.textContent = fs.ctaLabel;
                    }
                }
            }
            if (fs.copyrightText) {
                var copyHost = document.querySelector('.footer-bottom > div:first-child');
                if (copyHost) {
                    var yr = String(new Date().getFullYear());
                    copyHost.textContent = String(fs.copyrightText).replace(/\{year\}/gi, yr);
                }
            }
            if (Array.isArray(fs.bottomLinks) && fs.bottomLinks.length > 0) {
                var bottomLinksEl = document.querySelector('.footer-bottom-links');
                if (bottomLinksEl) {
                    bottomLinksEl.innerHTML = fs.bottomLinks.map(function (l) {
                        if (!l || !l.label || !l.url) return '';
                        var target = l.newTab ? ' target="_blank" rel="noopener noreferrer"' : '';
                        return '<a href="' + safeHref(l.url) + '"' + target + '>' + esc(l.label) + '</a>';
                    }).join('');
                }
            }
            if (Array.isArray(fs.platformLinks) && fs.platformLinks.length > 0) {
                var footerCols = document.querySelectorAll('.site-footer .footer-col');
                var platformCol = footerCols.length >= 3 ? footerCols[footerCols.length - 1] : null;
                var ul = platformCol ? platformCol.querySelector('.footer-col-links') : null;
                if (ul) {
                    ul.innerHTML = fs.platformLinks.map(function (l) {
                        if (!l || !l.label || !l.url) return '';
                        var target = l.newTab ? ' target="_blank" rel="noopener noreferrer"' : '';
                        return '<li><a href="' + safeHref(l.url) + '"' + target + '>' + esc(l.label) + '</a></li>';
                    }).join('');
                }
            }
        }

        // Sync Supported & Sponsored partner bar (and respect blank heading if admin cleared it)
        var partnersEl = document.getElementById('footer-partners');
        if (partnersEl) {
            var heading = partnersEl.querySelector('.footer-partners-heading');
            if (heading && cfg.partnerSectionTitle !== undefined && cfg.partnerSectionTitle !== null) {
                var cleanTitle = String(cfg.partnerSectionTitle).trim();
                if (cleanTitle) {
                    heading.textContent = cleanTitle;
                    heading.style.display = '';
                    heading.hidden = false;
                } else {
                    heading.textContent = '';
                    heading.style.display = 'none';
                    heading.hidden = true;
                }
            }
            if (Array.isArray(cfg.partnerAttributions)) {
                var activePartners = cfg.partnerAttributions.filter(function (p) {
                    return p && p.active !== false && p.enabled !== false && (p.html || p.label || p.name || p.imageUrl || p.logoUrl);
                });
                var row = partnersEl.querySelector('.footer-partners-row');
                if (activePartners.length > 0) {
                    if (row) {
                        row.innerHTML = activePartners.map(function (p) {
                            if (p.html && String(p.html).trim()) {
                                return '<span class="footer-partner-item">' + p.html + '</span>';
                            }
                            var safeName = String(p.label || p.name || p.linkTitle || 'Partner').replace(/[<>&"]/g, '');
                            var safeUrl = String(p.linkUrl || p.url || '#').replace(/"/g, '%22');
                            var safeLogo = String(p.imageUrl || p.logoUrl || '').replace(/"/g, '%22');
                            var relAttr = String(p.rel || 'dofollow').replace(/"/g, '');
                            if (safeLogo) {
                                return '<span class="footer-partner-item"><a href="' + safeUrl + '" rel="' + relAttr + '" target="_blank" title="' + safeName + '" aria-label="' + safeName + '" style="display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:14px;background:var(--bg-surface-elevated);border:1px solid var(--border-subtle);text-decoration:none;font:700 .76rem system-ui,sans-serif;color:var(--text-main);"><img src="' + safeLogo + '" alt="' + safeName + '" style="height:18px;width:auto;object-fit:contain;border-radius:3px;"><span>' + safeName + '</span></a></span>';
                            }
                            return '<span class="footer-partner-item"><a href="' + safeUrl + '" rel="' + relAttr + '" target="_blank" title="' + safeName + '" aria-label="' + safeName + '" style="display:inline-flex;align-items:center;justify-content:center;min-width:32px;height:28px;line-height:28px;padding:0 12px;background:#1e40af;color:#fff;border-radius:14px;text-decoration:none;font:700 .78rem system-ui,sans-serif;white-space:nowrap;">' + safeName + '</a></span>';
                        }).join('');
                    }
                    partnersEl.hidden = false;
                    partnersEl.style.display = '';
                } else {
                    if (row) row.innerHTML = '';
                    partnersEl.hidden = true;
                    partnersEl.style.display = 'none';
                }
            }
        }

        var plans = cfg.plans || {};
        if (plans.starter && plans.starter.priceUsd !== undefined) {
            document.querySelectorAll('[data-tier-price="starter"]').forEach(function (el) {
                el.textContent = '$' + plans.starter.priceUsd + '/mo';
            });
            document.querySelectorAll('[data-tier-price-num="starter"]').forEach(function (el) {
                el.textContent = '$' + plans.starter.priceUsd;
            });
        }
        if (plans.pro && plans.pro.priceUsd !== undefined) {
            document.querySelectorAll('[data-tier-price="pro"]').forEach(function (el) {
                el.textContent = '$' + plans.pro.priceUsd + '/mo';
            });
            document.querySelectorAll('[data-tier-price-num="pro"]').forEach(function (el) {
                el.textContent = '$' + plans.pro.priceUsd;
            });
        }
        if (plans.whitelabel && plans.whitelabel.priceUsd !== undefined) {
            document.querySelectorAll('[data-tier-price="whitelabel"]').forEach(function (el) {
                el.textContent = '$' + plans.whitelabel.priceUsd + '/mo';
            });
            document.querySelectorAll('[data-tier-price-num="whitelabel"]').forEach(function (el) {
                el.textContent = '$' + plans.whitelabel.priceUsd;
            });
        }
    }

    
    function ensureMobileNavDrawer() {
        if (document.getElementById('mobile-country-drawer') || document.getElementById('shell-mobile-drawer')) {
            // Homepage already has full competitions drawer — only bind if needed
            bindHamburgerOnly();
            return;
        }
        if (document.getElementById('shell-mobile-drawer')) return;

        var overlay = document.createElement('div');
        overlay.className = 'mobile-drawer-overlay';
        overlay.id = 'mobile-drawer-overlay';
        overlay.setAttribute('aria-hidden', 'true');

        var aside = document.createElement('aside');
        aside.className = 'mobile-country-drawer';
        aside.id = 'shell-mobile-drawer';
        aside.setAttribute('aria-label', 'Site menu');
        aside.setAttribute('aria-hidden', 'true');
        aside.innerHTML = [
            '<div class="mobile-drawer-header">',
            '  <div style="display:flex;align-items:center;gap:8px;">',
            '    <span style="font-size:18px;">☰</span>',
            '    <strong style="font-size:15px;color:var(--text-main);">Menu</strong>',
            '  </div>',
            '  <button class="close-button" id="close-mobile-drawer" type="button" aria-label="Close menu">✕</button>',
            '</div>',
            '<nav class="shell-mobile-nav" style="display:flex;flex-direction:column;gap:6px;padding-top:8px;">',
            '  <a class="mobile-extra-link" href="/?view=live">🔴 Live Scores</a>',
            '  <a class="mobile-extra-link" href="/">📅 Fixtures &amp; Tables</a>',
            '  <a class="mobile-extra-link" href="https://mynorra.xyz" target="_blank" rel="noopener">🔮 Predictions ↗</a>',
            '  <a class="mobile-extra-link" href="/pricing">Pricing</a>',
            '  <a class="mobile-extra-link" href="/docs">API Docs</a>',
            '  <a class="mobile-extra-link" href="/account">Account &amp; API Keys</a>',
            '  <a class="mobile-extra-link" href="/download/norrascore.apk" download="norrascore.apk">📲 Download App</a>',
            '  <a class="mobile-extra-link" href="/terms">Terms of Service</a>',
            '  <a class="mobile-extra-link" href="/privacy">Privacy Policy</a>',
            '</nav>'
        ].join('');

        document.body.appendChild(overlay);
        document.body.appendChild(aside);
        bindHamburgerOnly();
    }

    function openShellDrawer() {
        var overlay = document.getElementById('mobile-drawer-overlay');
        var drawer = document.getElementById('shell-mobile-drawer') || document.getElementById('mobile-country-drawer');
        if (overlay) {
            overlay.classList.add('active');
            overlay.setAttribute('aria-hidden', 'false');
        }
        if (drawer) {
            drawer.classList.add('active');
            drawer.setAttribute('aria-hidden', 'false');
        }
        document.body.style.overflow = 'hidden';
    }

    function closeShellDrawer() {
        var overlay = document.getElementById('mobile-drawer-overlay');
        var drawer = document.getElementById('shell-mobile-drawer') || document.getElementById('mobile-country-drawer');
        if (overlay) {
            overlay.classList.remove('active');
            overlay.setAttribute('aria-hidden', 'true');
        }
        if (drawer) {
            drawer.classList.remove('active');
            drawer.setAttribute('aria-hidden', 'true');
        }
        document.body.style.overflow = '';
    }

    function bindHamburgerOnly() {
        var ham = document.getElementById('mobile-hamburger-btn');
        var closeBtn = document.getElementById('close-mobile-drawer');
        var overlay = document.getElementById('mobile-drawer-overlay');
        // Share a single binding flag with app.js so we NEVER attach duplicate toggle listeners
        // (two toggle listeners on one click immediately open and re-close the drawer!).
        if (ham && !ham.dataset.hamburgerBound && !ham.dataset.wired && !ham.dataset.shellBound) {
            ham.dataset.hamburgerBound = '1';
            ham.dataset.shellBound = '1';
            ham.addEventListener('click', function (e) {
                e.preventDefault();
                var drawer = document.getElementById('mobile-country-drawer') || document.getElementById('shell-mobile-drawer');
                if (drawer && drawer.classList.contains('active')) closeShellDrawer();
                else openShellDrawer();
            });
        }
        if (closeBtn && !closeBtn.dataset.drawerCloseBound && !closeBtn.dataset.wired && !closeBtn.dataset.shellBound) {
            closeBtn.dataset.drawerCloseBound = '1';
            closeBtn.dataset.shellBound = '1';
            closeBtn.addEventListener('click', function (e) {
                e.preventDefault();
                closeShellDrawer();
            });
        }
        if (overlay && !overlay.dataset.drawerCloseBound && !overlay.dataset.wired && !overlay.dataset.shellBound) {
            overlay.dataset.drawerCloseBound = '1';
            overlay.dataset.shellBound = '1';
            overlay.addEventListener('click', closeShellDrawer);
        }
        if (!window.__norraDrawerEscBound) {
            window.__norraDrawerEscBound = true;
            document.addEventListener('keydown', function (e) {
                if (e.key === 'Escape') closeShellDrawer();
            });
        }
    }

    function init() {
        bindThemeButtons();
        ensureMobileNavDrawer();
        // Before config arrives, hide social icons that are not yet proven configured
        (function hideUnsetSocialDefaults() {
            ['discord', 'github', 'facebook', 'instagram', 'youtube', 'linkedin'].forEach(function (key) {
                var a = document.getElementById('social-link-' + key);
                if (a) { a.style.display = 'none'; a.hidden = true; }
            });
        })();

        function loadCfg(url) {
            return fetch(url, { headers: { Accept: 'application/json' } })
                .then(function (r) { return r.ok ? r.json() : null; });
        }
        loadCfg('/api/v1/settings/public')
            .then(function (cfg) {
                if (cfg && (cfg.branding || cfg.plans)) return cfg;
                return loadCfg('/api/v1/ads');
            })
            .then(function (cfg) {
                if (!cfg) return loadCfg('/api/ads/active');
                return cfg;
            })
            .then(applyBrandingAndPricing)
            .catch(function () {});
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
