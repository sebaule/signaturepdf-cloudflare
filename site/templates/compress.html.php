<!doctype html>
<html lang="<?php echo $TRANSLATION_LANGUAGE ?>" dir="<?php echo $DIRECTION_LANGUAGE ?>" style="direction: <?php echo $DIRECTION_LANGUAGE ?>;">
<head>
    <?php include('components/header.html.php'); ?>
    <title>Signature PDF - Alléger un PDF</title>
    <meta name="description" content="Réduire le poids d'un PDF jusqu'à une taille maximale, directement dans le navigateur.">
</head>
<body>
<noscript>
    <div class="alert alert-danger text-center" role="alert">
        <i class="bi bi-exclamation-triangle"></i> <?php echo _("Site not functional without JavaScript enabled");  ?>
    </div>
</noscript>
<div id="page-upload">
    <?php include('components/navtab.html.php'); ?>
    <div class="px-3 py-3 text-center fullpage">
        <i class="bi bi-chevron-bar-contract display-3"></i>
        <h1 class="mb-0 h2 mt-3" data-cfx="cmp_title"></h1>
        <p class="mt-2 pb-2" data-cfx="cmp_sub"></p>
        <?php $uploadNoDemo = true; ?>
        <?php $uploadOffline = true; ?>
        <?php include "components/upload.html.php"; ?>

        <div id="compress-panel" class="col-md-8 col-lg-6 col-xl-5 col-xxl-4 mx-auto text-start d-none">
            <p class="mb-3 text-center text-truncate"><i class="bi bi-file-earmark-pdf"></i> <strong id="cmp-name"></strong> <span class="text-muted">· <span data-cfx="cmp_current"></span> <span id="cmp-size"></span></span></p>

            <label for="cmp-target" class="form-label fw-semibold" data-cfx="cmp_target"></label>
            <div class="input-group mb-2">
                <input id="cmp-target" type="number" min="0.1" max="1000" step="0.1" value="2" class="form-control form-control-lg" inputmode="decimal">
                <span class="input-group-text" data-cfx="cmp_unit"></span>
            </div>
            <div class="d-flex flex-wrap gap-2 mb-3" id="cmp-presets">
                <button type="button" class="btn btn-sm btn-outline-secondary" data-mb="0.5">0,5</button>
                <button type="button" class="btn btn-sm btn-outline-secondary" data-mb="1">1</button>
                <button type="button" class="btn btn-sm btn-outline-secondary" data-mb="2">2</button>
                <button type="button" class="btn btn-sm btn-outline-secondary" data-mb="5">5</button>
                <button type="button" class="btn btn-sm btn-outline-secondary" data-mb="10">10</button>
            </div>

            <div class="form-check mb-3">
                <input class="form-check-input" type="checkbox" id="cmp-gray">
                <label class="form-check-label" for="cmp-gray" data-cfx="cmp_gray"></label>
            </div>

            <div class="alert alert-warning small py-2" data-cfx="cmp_warn"></div>

            <div class="d-grid">
                <button type="button" id="cmp-run" class="btn btn-primary btn-lg"><i class="bi bi-chevron-bar-contract"></i> <span data-cfx="cmp_run"></span></button>
            </div>

            <div id="cmp-progress" class="mt-3 d-none">
                <div class="progress" role="progressbar" style="height: 8px;"><div id="cmp-bar" class="progress-bar" style="width: 0%"></div></div>
                <p id="cmp-status" class="small text-muted mt-2 mb-0 text-center"></p>
            </div>

            <div id="cmp-error" class="alert alert-danger mt-3 d-none"></div>

            <div id="cmp-result" class="card text-bg-light shadow mt-4 d-none">
                <div class="card-body text-center">
                    <h5 class="card-title mb-1"><i class="bi bi-file-earmark"></i> <span id="cmp-before"></span> <i class="bi bi-caret-right-fill"></i> <strong><i class="bi bi-file-earmark-zip"></i> <span id="cmp-after"></span></strong></h5>
                    <p id="cmp-gain" class="text-muted mb-2"></p>
                    <p id="cmp-note" class="small mb-3"></p>
                    <button type="button" id="cmp-download" class="btn btn-primary"><i class="bi bi-download"></i> <span data-cfx="cmp_download"></span></button>
                </div>
            </div>
        </div>
    </div>
    <?php include('components/footer.html.php'); ?>
</div>

<?php $loadJs = ['pdf-lib.js' => true, 'pdf.js' => true]; include('components/common.html.php'); ?>
<script src="<?php echo $REVERSE_PROXY_URL; ?>/js/compress.js?<?php echo ($COMMIT) ? $COMMIT : filemtime($ROOT."/public/js/compress.js") ?>"></script>
</body>
</html>
