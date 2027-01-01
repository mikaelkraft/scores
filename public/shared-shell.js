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
        var moonSvg = '<svg class="ph-icon" width="16" height="16" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M233.54,142.23a8,8,0,0,0-8-2,88.08,88.08,0,0,1-109.8-109.8,8,8,0,0,0-10-10,104.84,104.84,0,0,0-52.91,37A104,104,0,0,0,136,224a103.09,103.09,0,0,0,62.52-20.88,104.84,104.84,0,0,0,37-52.91A8,8,0,0,0,233.54,142.23ZM188.9,190.36A88,88,0,0,1,65.64,67.09,89,89,0,0,1,98.69,40.48C94,77.67,106.25,115.65,134,143.39s65.72,40,102.91,35.3A89,89,0,0,1,188.9,190.36Z"/></svg>';
        var sunSvg = '<svg class="ph-icon" width="16" height="16" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M120,40V16a8,8,0,0,1,16,0V40a8,8,0,0,1-16,0Zm72,88a64,64,0,1,1-64-64A64.07,64.07,0,0,1,192,128Zm-16,0a48,48,0,1,0-48,48A48.05,48.05,0,0,0,176,128ZM58.34,69.66A8,8,0,0,0,69.66,58.34l-16-16A8,8,0,0,0,42.34,53.66Zm0,116.68-16,16a8,8,0,0,0,11.32,11.32l16-16a8,8,0,0,0-11.32-11.32ZM192,72a8,8,0,0,0,5.66-2.34l16-16a8,8,0,0,0-11.32-11.32l-16,16A8,8,0,0,0,192,72Zm5.66,114.34a8,8,0,0,0-11.32,11.32l16,16a8,8,0,0,0,11.32-11.32ZM48,128a8,8,0,0,0-8-8H16a8,8,0,0,0,0,16H40A8,8,0,0,0,48,128Zm80,80a8,8,0,0,0-8,8v24a8,8,0,0,0,16,0V216A8,8,0,0,0,128,208Zm112-88H216a8,8,0,0,0,0,16h24a8,8,0,0,0,0-16Z"/></svg>';
        var iconHtml = isLight ? moonSvg : sunSvg;
        var title = 'Switch to ' + (isLight ? 'Dark' : 'Light') + ' Mode';
        var b1 = document.getElementById('theme-toggle');
        var b2 = document.getElementById('sticky-theme-toggle');
        if (b1) { b1.innerHTML = iconHtml; b1.title = title; }
        if (b2) { b2.innerHTML = iconHtml; b2.title = title; }
        document.querySelectorAll('.btn-theme-pill').forEach(function (b) { b.innerHTML = iconHtml; b.title = title; });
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
                facebook: { title: 'Facebook', svg: '<svg class="ph-icon" width="16" height="16" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M128,24A104,104,0,1,0,232,128,104.11,104.11,0,0,0,128,24Zm8,191.63V152h24a8,8,0,0,0,0-16H136V112a16,16,0,0,1,16-16h16a8,8,0,0,0,0-16H152a32,32,0,0,0-32,32v24H96a8,8,0,0,0,0,16h24v63.63a88,88,0,1,1,16,0Z"/></svg>' },
                instagram: { title: 'Instagram', svg: '<svg class="ph-icon" width="16" height="16" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M128,80a48,48,0,1,0,48,48A48.05,48.05,0,0,0,128,80Zm0,80a32,32,0,1,1,32-32A32,32,0,0,1,128,160ZM176,24H80A56.06,56.06,0,0,0,24,80v96a56.06,56.06,0,0,0,56,56h96a56.06,56.06,0,0,0,56-56V80A56.06,56.06,0,0,0,176,24Zm40,152a40,40,0,0,1-40,40H80a40,40,0,0,1-40-40V80A40,40,0,0,1,80,40h96a40,40,0,0,1,40,40ZM192,76a12,12,0,1,1-12-12A12,12,0,0,1,192,76Z"/></svg>' },
                youtube: { title: 'YouTube', svg: '<svg class="ph-icon" width="16" height="16" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M164.44,121.34l-48-32A8,8,0,0,0,104,96v64a8,8,0,0,0,12.44,6.66l48-32a8,8,0,0,0,0-13.32ZM120,145.05V111l25.58,17ZM234.33,69.52a24,24,0,0,0-14.49-16.4C185.56,39.88,131,40,128,40s-57.56-.12-91.84,13.12a24,24,0,0,0-14.49,16.4C19.08,79.5,16,97.74,16,128s3.08,48.5,5.67,58.48a24,24,0,0,0,14.49,16.41C69,215.56,120.4,216,127.34,216h1.32c6.94,0,58.37-.44,91.18-13.11a24,24,0,0,0,14.49-16.41c2.59-10,5.67-28.22,5.67-58.48S236.92,79.5,234.33,69.52Zm-15.49,113a8,8,0,0,1-4.77,5.49c-31.65,12.22-85.48,12-86,12H128c-.54,0-54.33.2-86-12a8,8,0,0,1-4.77-5.49C34.8,173.39,32,156.57,32,128s2.8-45.39,5.16-54.47A8,8,0,0,1,41.93,68c30.52-11.79,81.66-12,85.85-12h.27c.54,0,54.38-.18,86,12a8,8,0,0,1,4.77,5.49C221.2,82.61,224,99.43,224,128S221.2,173.39,218.84,182.47Z"/></svg>' },
                linkedin: { title: 'LinkedIn', svg: '<svg class="ph-icon" width="16" height="16" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M216,24H40A16,16,0,0,0,24,40V216a16,16,0,0,0,16,16H216a16,16,0,0,0,16-16V40A16,16,0,0,0,216,24Zm0,192H40V40H216V216ZM96,112v64a8,8,0,0,1-16,0V112a8,8,0,0,1,16,0Zm88,28v36a8,8,0,0,1-16,0V140a20,20,0,0,0-40,0v36a8,8,0,0,1-16,0V112a8,8,0,0,1,15.79-1.78A36,36,0,0,1,184,140ZM100,84A12,12,0,1,1,88,72,12,12,0,0,1,100,84Z"/></svg>' }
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
                            var rawLabel = String(p.label || p.name || '').trim();
                            var safeName = String(rawLabel || p.linkTitle || 'Partner').replace(/[<>&"]/g, '');
                            var safeLabel = rawLabel.replace(/[<>&"]/g, '');
                            var safeUrl = String(p.linkUrl || p.url || '#').replace(/"/g, '%22');
                            var safeLogo = String(p.imageUrl || p.logoUrl || '').replace(/"/g, '%22');
                            var relAttr = String(p.rel || 'dofollow').replace(/"/g, '');
                            var targetAttr = p.openInNewTab === false ? '' : ' target="_blank"';
                            var thumbH = Math.min(Math.max(Number(p.height) || 20, 16), 36);
                            var thumbW = Math.min(Math.max(Number(p.width) || 28, 16), 48);
                            if (safeLogo) {
                                if (safeLabel) {
                                    return '<span class="footer-partner-item"><a class="footer-partner-badge" href="' + safeUrl + '" rel="' + relAttr + '"' + targetAttr + ' title="' + safeName + '" aria-label="' + safeName + '"><img src="' + safeLogo + '" alt="' + safeLabel + '" style="height:' + thumbH + 'px;width:auto;max-width:' + thumbW + 'px;object-fit:contain;border-radius:4px;"><span>' + safeLabel + '</span></a></span>';
                                }
                                return '<span class="footer-partner-item"><a href="' + safeUrl + '" rel="' + relAttr + '"' + targetAttr + ' title="' + safeName + '" aria-label="' + safeName + '"><img src="' + safeLogo + '" alt="' + safeName + '" style="height:' + thumbH + 'px;width:auto;max-width:' + (Number(p.width) || 80) + 'px;object-fit:contain;border-radius:4px;"></a></span>';
                            }
                            return '<span class="footer-partner-item"><a href="' + safeUrl + '" rel="' + relAttr + '"' + targetAttr + ' title="' + safeName + '" aria-label="' + safeName + '" style="display:inline-flex;align-items:center;justify-content:center;min-width:32px;height:28px;line-height:28px;padding:0 12px;background:#1e40af;color:#fff;border-radius:14px;text-decoration:none;font:700 .78rem system-ui,sans-serif;white-space:nowrap;">' + safeName + '</a></span>';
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
            '    <svg class="ph-icon" width="18" height="18" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M224,128a8,8,0,0,1-8,8H40a8,8,0,0,1,0-16H216A8,8,0,0,1,224,128ZM40,72H216a8,8,0,0,0,0-16H40a8,8,0,0,0,0,16ZM216,184H40a8,8,0,0,0,0,16H216a8,8,0,0,0,0-16Z"/></svg>',
            '    <strong style="font-size:15px;color:var(--text-main);">Menu</strong>',
            '  </div>',
            '  <button class="close-button" id="close-mobile-drawer" type="button" aria-label="Close menu"><svg class="ph-icon" width="16" height="16" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M205.66,194.34a8,8,0,0,1-11.32,11.32L128,139.31,61.66,205.66a8,8,0,0,1-11.32-11.32L116.69,128,50.34,61.66A8,8,0,0,1,61.66,50.34L128,116.69l66.34-66.35a8,8,0,0,1,11.32,11.32L139.31,128Z"/></svg></button>',
            '</div>',
            '<nav class="shell-mobile-nav" style="display:flex;flex-direction:column;gap:6px;padding-top:8px;">',
            '  <a class="mobile-extra-link" href="/?view=live"><svg class="ph-icon" width="14" height="14" viewBox="0 0 256 256" fill="#ef4444" aria-hidden="true"><circle cx="128" cy="128" r="88"/></svg> Live Scores</a>',
            '  <a class="mobile-extra-link" href="/"><svg class="ph-icon" width="14" height="14" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M208,32H184V24a8,8,0,0,0-16,0v8H88V24a8,8,0,0,0-16,0v8H48A16,16,0,0,0,32,48V208a16,16,0,0,0,16,16H208a16,16,0,0,0,16-16V48A16,16,0,0,0,208,32ZM72,48v8a8,8,0,0,0,16,0V48h80v8a8,8,0,0,0,16,0V48h24V80H48V48ZM208,208H48V96H208V208Z"/></svg> Fixtures &amp; Tables</a>',
            '  <a class="mobile-extra-link" href="https://mynorra.xyz" target="_blank" rel="noopener"><svg class="ph-icon" width="14" height="14" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M197.58,129.06l-51.61-19-19-51.65a15.92,15.92,0,0,0-29.88,0L78.07,110l-51.65,19a15.92,15.92,0,0,0,0,29.88L78,178l19,51.62a15.92,15.92,0,0,0,29.88,0l19-51.61,51.65-19a15.92,15.92,0,0,0,0-29.88ZM140.39,163a15.87,15.87,0,0,0-9.43,9.43l-19,51.46L93,172.39A15.87,15.87,0,0,0,83.61,163h0L32.15,144l51.46-19A15.87,15.87,0,0,0,93,115.61l19-51.46,19,51.46a15.87,15.87,0,0,0,9.43,9.43l51.46,19ZM144,40a8,8,0,0,1,8-8h16V16a8,8,0,0,1,16,0V32h16a8,8,0,0,1,0,16H184V64a8,8,0,0,1-16,0V48H152A8,8,0,0,1,144,40Z"/></svg> Predictions ↗</a>',
            '  <a class="mobile-extra-link" href="/pricing">Pricing</a>',
            '  <a class="mobile-extra-link" href="/docs">API Docs</a>',
            '  <a class="mobile-extra-link" href="/account">Account &amp; API Keys</a>',
            '  <a class="mobile-extra-link" href="/download/norrascore.apk" download="norrascore.apk"><svg class="ph-icon" width="14" height="14" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M176,16H80A24,24,0,0,0,56,40V216a24,24,0,0,0,24,24h96a24,24,0,0,0,24-24V40A24,24,0,0,0,176,16ZM72,64H184V192H72Zm8-32h96a8,8,0,0,1,8,8v8H72V40A8,8,0,0,1,80,32Zm96,192H80a8,8,0,0,1-8-8v-8H184v8A8,8,0,0,1,176,224Z"/></svg> Download App</a>',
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
