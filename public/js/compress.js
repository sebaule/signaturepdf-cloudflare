/*
 * Signature PDF sur Cloudflare — alléger un PDF dans le navigateur (AGPL-3.0-or-later).
 * Le fichier ne quitte jamais l'appareil. Deux étapes :
 *   1. réécriture sans perte (le texte reste sélectionnable) ;
 *   2. si la taille voulue n'est pas atteinte : chaque page devient une image JPEG, et on cherche (recherche
 *      dichotomique) le niveau de qualité le plus élevé qui tient sous la taille maximale demandée.
 */
(function () {
    'use strict';

    // du plus fidèle au plus léger (résolution en points par pouce, qualité JPEG)
    const LADDER = [
        { dpi: 220, q: 0.92 }, { dpi: 190, q: 0.88 },
        { dpi: 150, q: 0.82 }, { dpi: 130, q: 0.72 }, { dpi: 110, q: 0.62 }, { dpi: 96, q: 0.52 },
        { dpi: 80, q: 0.45 }, { dpi: 68, q: 0.38 }, { dpi: 56, q: 0.32 }, { dpi: 48, q: 0.28 },
    ];
    const MAX_PIXELS = 16000000; // limite des canvas sur mobile (iOS)

    const $ = function (id) { return document.getElementById(id); };
    const t = function (k) { return (window.CFX ? window.CFX.t(k) : k); };
    const mo = function (bytes) { return (Math.round(bytes / 1000 / 1000 * 100) / 100).toLocaleString(document.documentElement.lang || 'fr', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' ' + t('cmp_unit'); };

    let file = null;
    let result = null; // { blob, name }
    let running = false;

    function show(id, on) { $(id).classList.toggle('d-none', !on); }
    function fail(msg) { $('cmp-error').textContent = msg; show('cmp-error', true); }
    function progress(pct, text) { $('cmp-bar').style.width = Math.max(0, Math.min(100, pct)) + '%'; $('cmp-status').textContent = text; }
    const tick = function () { return new Promise(function (r) { setTimeout(r, 0); }); };

    /** Étape 1 : réécriture sans perte. Renvoie null si impossible. */
    async function rewriteLossless(bytes) {
        try {
            const doc = await PDFLib.PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
            return await doc.save({ useObjectStreams: true });
        } catch (e) { return null; }
    }

    /** Étape 2 : pages converties en images JPEG au niveau `lv`. */
    async function rasterize(pdf, lv, gray, onPage) {
        const out = await PDFLib.PDFDocument.create();
        try {
            const info = (await pdf.getMetadata()).info || {};
            if (info.Title) out.setTitle(String(info.Title));
        } catch (e) { /* ignore */ }
        out.setProducer('Signature PDF');
        for (let p = 1; p <= pdf.numPages; p++) {
            const page = await pdf.getPage(p);
            const v1 = page.getViewport({ scale: 1 });
            const scale = Math.min(lv.dpi / 72, Math.sqrt(MAX_PIXELS / (v1.width * v1.height)));
            const vp = page.getViewport({ scale: scale });
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.floor(vp.width));
            canvas.height = Math.max(1, Math.floor(vp.height));
            const ctx = canvas.getContext('2d', { willReadFrequently: gray });
            ctx.fillStyle = '#fff';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            await page.render({ canvasContext: ctx, viewport: vp }).promise;
            if (gray) {
                const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
                const d = img.data;
                for (let i = 0; i < d.length; i += 4) { const g = (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) | 0; d[i] = d[i + 1] = d[i + 2] = g; }
                ctx.putImageData(img, 0, 0);
            }
            const blob = await new Promise(function (r) { canvas.toBlob(r, 'image/jpeg', lv.q); });
            canvas.width = canvas.height = 0; // libère la mémoire
            const jpg = await out.embedJpg(new Uint8Array(await blob.arrayBuffer()));
            const np = out.addPage([v1.width, v1.height]);
            np.drawImage(jpg, { x: 0, y: 0, width: v1.width, height: v1.height });
            page.cleanup();
            onPage(p, pdf.numPages);
            await tick();
        }
        return await out.save({ useObjectStreams: true });
    }

    async function run() {
        if (running || !file) return;
        const target = Math.round(parseFloat($('cmp-target').value.replace(',', '.')) * 1000 * 1000);
        if (!Number.isFinite(target) || target < 50 * 1000) { fail(t('cmp_bad_target')); return; }
        const gray = $('cmp-gray').checked;
        running = true; result = null;
        show('cmp-error', false); show('cmp-result', false); show('cmp-progress', true);
        $('cmp-run').disabled = true;
        try {
            const original = new Uint8Array(await file.arrayBuffer());
            if (original.length <= target) {
                progress(100, '');
                show('cmp-progress', false);
                fail(t('cmp_already').replace('{size}', mo(original.length)));
                return;
            }

            // étape 1 : sans perte
            progress(5, t('cmp_step_lossless'));
            await tick();
            const lossless = await rewriteLossless(original);
            if (lossless && lossless.length <= target && lossless.length < original.length) {
                return done(new Blob([lossless], { type: 'application/pdf' }), original.length, true, null);
            }

            // étape 2 : pages en images, recherche dichotomique du meilleur niveau
            let pdf;
            try { pdf = await pdfjsLib.getDocument({ data: original.slice() }).promise; }
            catch (e) { fail(e && e.name === 'PasswordException' ? t('cmp_password') : t('cmp_unreadable')); return; }

            const cache = {};
            let tries = 0;
            const maxTries = Math.ceil(Math.log2(LADDER.length + 1)) + 1;
            const attempt = async function (idx) {
                if (cache[idx]) return cache[idx];
                tries++;
                const lv = LADDER[idx];
                const bytes = await rasterize(pdf, lv, gray, function (p, n) {
                    progress(10 + 85 * ((tries - 1) + p / n) / maxTries, t('cmp_step_try').replace('{n}', String(tries)).replace('{p}', String(p)).replace('{total}', String(n)));
                });
                cache[idx] = bytes;
                return bytes;
            };
            let lo = 0, hi = LADDER.length - 1, best = -1;
            while (lo <= hi) {
                const mid = (lo + hi) >> 1;
                const bytes = await attempt(mid);
                if (bytes.length <= target) { best = mid; hi = mid - 1; } else { lo = mid + 1; }
            }
            if (best >= 0) {
                return done(new Blob([cache[best]], { type: 'application/pdf' }), original.length, false, LADDER[best]);
            }
            // même le niveau le plus léger dépasse la taille voulue : on donne ce qu'on a obtenu
            const last = await attempt(LADDER.length - 1);
            if (last.length >= original.length) { fail(t('cmp_nothing')); return; }
            return done(new Blob([last], { type: 'application/pdf' }), original.length, false, LADDER[LADDER.length - 1], target);
        } catch (e) {
            console.error(e);
            fail(t('cmp_error'));
        } finally {
            running = false;
            $('cmp-run').disabled = false;
            show('cmp-progress', false);
        }
    }

    function done(blob, originalSize, lossless, level, missedTarget) {
        const base = file.name.replace(/\.pdf$/i, '');
        result = { blob: blob, name: base + '-allege.pdf' };
        $('cmp-before').textContent = mo(originalSize);
        $('cmp-after').textContent = mo(blob.size);
        $('cmp-gain').textContent = t('cmp_gain').replace('{pct}', String(Math.max(0, Math.round(100 - blob.size * 100 / originalSize))));
        let note = lossless ? t('cmp_note_lossless') : t('cmp_note_raster').replace('{dpi}', String(level.dpi));
        if (missedTarget) note = t('cmp_missed').replace('{target}', mo(missedTarget)) + ' ' + note;
        $('cmp-note').textContent = note;
        $('cmp-note').className = 'small mb-3 ' + (missedTarget ? 'text-danger' : 'text-muted');
        show('cmp-result', true);
        $('cmp-download').focus();
    }

    function onFile() {
        const f = $('input_pdf_upload').files[0];
        show('cmp-error', false); show('cmp-result', false);
        if (!f) { file = null; show('compress-panel', false); return; }
        file = f;
        $('cmp-name').textContent = f.name;
        $('cmp-size').textContent = mo(f.size);
        // taille cible proposée : 2 Mo, ou la moitié du fichier s'il est déjà léger
        if (f.size < 2 * 1000 * 1000) $('cmp-target').value = String(Math.max(0.1, Math.floor(f.size / 2000 / 100) / 10));
        show('compress-panel', true);
    }

    document.addEventListener('DOMContentLoaded', function () {
        $('input_pdf_upload').addEventListener('change', onFile);
        $('cmp-run').addEventListener('click', run);
        $('cmp-download').addEventListener('click', function () { if (result) download(result.blob, result.name); });
        $('cmp-presets').addEventListener('click', function (e) {
            const b = e.target.closest('button[data-mb]');
            if (b) $('cmp-target').value = b.dataset.mb;
        });
    });
})();
