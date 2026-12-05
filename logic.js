// --- ELECTRON DETECTION & IPC HOOKS (GLOBAL) ---
let ipcRenderer = null;
let electronClipboard = null;
let electronNativeImage = null;
let isElectron = false;
let appVersion = 'Dev Build'; // Fallback
let pendingFiles = [];
let fs = null;
let path = null;
let os = null;

try {
    if (typeof require !== 'undefined') {
        const electron = require('electron');
        ipcRenderer = electron.ipcRenderer;
        electronClipboard = electron.clipboard;
        electronNativeImage = electron.nativeImage;
        fs = require('fs');
        path = require('path');
        os = require('os');
        isElectron = true;
        try { appVersion = require('./package.json').version; } catch (e) { }
        console.log("Environment: Real Electron App");

        ipcRenderer.on('add-files-from-system', (event, filePaths) => {
            if (window.electronProcessFiles) {
                window.electronProcessFiles(filePaths, 'electron');
            } else if (filePaths && filePaths.length > 0) {
                pendingFiles.push(...filePaths);
            }
        });
    }
} catch (e) {
    console.log("Environment: Browser Preview (No Node/Electron)");
}

document.addEventListener('DOMContentLoaded', () => {
    // --- PERSISTENCE & INITIAL STATE ---
    const savedSettings = localStorage.getItem('combine-app-settings');
    const initialSettings = savedSettings ? JSON.parse(savedSettings) : { theme: 'light', view: 'grid', resizeToFit: false, gridCols: 3, expandedCardSize: 150, keepExpanded: false, autoAnnotatePaste: false };

    const DEFAULT_EXPORT_PREFS = {
        mode: 'merge',
        zipOutput: false,
        imageFormat: 'png',
        imageDpiPreset: '150',
        imageCustomDpi: 200,
        imageQuality: 90,
        pageSize: initialSettings.resizeToFit ? 'a4' : 'original',
        fitMode: 'width',
        compressionPreset: 'none',
        triggerDpi: 300,
        targetDpi: 150,
        jpegQuality: 85,
        bookmarks: true,
        redactBlur: true,
        stripMetadata: false
    };

    let savedExportPrefs = {};
    try {
        const rawExportPrefs = localStorage.getItem('combine-export-prefs');
        if (rawExportPrefs) savedExportPrefs = JSON.parse(rawExportPrefs) || {};
    } catch (_) { }

    let exportPrefs = { ...DEFAULT_EXPORT_PREFS, ...savedExportPrefs };
    let exportScope = 'all';
    let lastExportResultInfo = null;

    let activeDrag = null; // Central state for all drag operations: { type: 'internal' | 'external' }

    let state = {
        theme: initialSettings.theme,
        view: initialSettings.view,
        resizeToFit: exportPrefs.pageSize !== 'original',
        gridCols: initialSettings.gridCols || 3,
        expandedCardSize: initialSettings.expandedCardSize || 150,
        keepExpanded: initialSettings.keepExpanded || false,
        autoAnnotatePaste: initialSettings.autoAnnotatePaste || false,
        expandedContainerId: null,
        selected: new Set(),
        lastSelectedId: null,
        items: [],
        history: [],
        future: [],
        // Viewer State
        viewer: {
            isOpen: false,
            itemId: null, // The ID of the item (file or page) being viewed
            pageId: null, // The specific page ID
            scale: 1.0,
            rotation: 0,
            tool: 'pan', // 'pan' or 'region'
            selection: null, // { startX, startY, currentX, currentY }
            isDragging: false,
            startX: 0,
            startY: 0,
            scrollLeft: 0,
            scrollTop: 0,
            renderDebounce: null
        },
    };

    // Apply initial visual settings immediately
    document.body.className = `theme-${state.theme}`;
    document.getElementById('app-window').className = `theme-${state.theme} relative`;
    document.getElementById('theme-icon').className = state.theme === 'light' ? 'fas fa-moon text-xs' : 'fas fa-sun text-xs';
    const autoAnnotChk = document.getElementById('auto-annotate-paste-chk');
    if (autoAnnotChk) autoAnnotChk.checked = !!state.autoAnnotatePaste;
    if (isElectron && ipcRenderer) {
        ipcRenderer.send('set-native-theme', state.theme);
    }

    // PDF Caching for Thumbnails
    let pdfDocCache = {};

    const dom = {
        window: document.getElementById('app-window'),
        gridView: document.getElementById('grid-view'),
        listView: document.getElementById('list-view'),
        startView: document.getElementById('start-view'),
        markerV: document.getElementById('marker-v'),
        markerH: document.getElementById('marker-h'),
        mainScroll: document.getElementById('main-scroll'),
        statusMsg: document.getElementById('status-msg'),
        settingsModal: document.getElementById('settings-modal'),
        helpModal: document.getElementById('help-modal'),
        resetModal: document.getElementById('reset-modal'),
        messageModal: document.getElementById('message-modal'),
        exportModal: document.getElementById('export-modal'),
        exportSummaryModal: document.getElementById('export-summary-modal'),
        fileInput: document.getElementById('file-input'),
        viewerModal: document.getElementById('viewer-modal'),
        viewerContentWrapper: document.getElementById('viewer-content-wrapper'),
        viewerContent: document.getElementById('viewer-content'),
        viewerViewport: document.getElementById('viewer-viewport'),
        viewerScaleInput: document.getElementById('viewer-scale-input'),
        viewerModeBtn: document.getElementById('viewer-mode-btn'),
        viewerLoading: document.getElementById('viewer-loading'),
        viewerFilename: document.getElementById('viewer-filename'),
        viewerCounter: document.getElementById('viewer-counter'),
        itemContextMenu: document.getElementById('item-context-menu'),
        bgContextMenu: document.getElementById('bg-context-menu')
    };

    // --- UI SETUP ---
    const aboutVersionDisplay = document.getElementById('about-version-display');
    if (aboutVersionDisplay) aboutVersionDisplay.innerText = 'Version ' + appVersion;

    const selectionBox = document.createElement('div');
    selectionBox.id = 'viewer-selection-box';
    selectionBox.className = 'absolute border-2 border-[var(--ring-color)] bg-[var(--ring-color)]/20 hidden z-50 pointer-events-none';
    dom.viewerViewport.appendChild(selectionBox);

    // --- DRAG-AND-DROP STATE ---
    let dragSource = null;
    let dropTarget = null;

    function handleWindowDragEnter(e) {
        e.preventDefault();
        e.stopPropagation();
        // If a drag is already active (e.g., internal drag), do nothing.
        if (activeDrag) return;

        // Check if files are being dragged from the OS.
        if (e.dataTransfer.types.includes('Files')) {
            activeDrag = { type: 'external' };
            dom.mainScroll.classList.add('border-dashed', 'border-4', 'border-[var(--ring-color)]', 'border-opacity-50');
        }
    }

    function handleWindowDragOver(e) {
        e.preventDefault();
        e.stopPropagation();
        if (!activeDrag) return;

        if (activeDrag.type === 'external') {
            e.dataTransfer.dropEffect = 'copy'; // Show the "copy" cursor.
        } else if (activeDrag.type === 'internal') {
            handleItemReorderDragOver(e); // Delegate to the reordering logic.
        }
    }

    function handleWindowDragLeave(e) {
        e.preventDefault();
        e.stopPropagation();
        // If the mouse leaves the window, reset the drag state.
        if (e.relatedTarget === null || e.relatedTarget.nodeName === "HTML") {
            if (activeDrag && activeDrag.type === 'external') {
                dom.mainScroll.classList.remove('border-dashed', 'border-4', 'border-[var(--ring-color)]', 'border-opacity-50');
            }
            activeDrag = null;
        }
    }

    function handleWindowDrop(e) {
        e.preventDefault();
        e.stopPropagation();
        if (!activeDrag) return;

        dom.mainScroll.classList.remove('border-dashed', 'border-4', 'border-[var(--ring-color)]', 'border-opacity-50');

        if (activeDrag.type === 'external') {
            const files = Array.from(e.dataTransfer.files).filter(f => !state.items.some(item => item.name === f.name));
            if (files.length > 0) {
                const inputs = isElectron ? files.map(f => f.path) : files;
                processFiles(inputs, isElectron ? 'electron' : 'browser');
            }
        } else if (activeDrag.type === 'internal') {
            handleItemReorderDrop(e); // Delegate to the reordering logic.
        }
        activeDrag = null; // Finalize and reset drag state.
    }

    // The internal reorder drag listeners are now handled by the centralized
    // window drag handlers, which delegate to handleItemReorderDragOver and handleItemReorderDrop.
    // Attach the new centralized drag handlers to the main app window.
    dom.window.addEventListener('dragenter', handleWindowDragEnter);
    dom.window.addEventListener('dragover', handleWindowDragOver);
    dom.window.addEventListener('dragleave', handleWindowDragLeave);
    dom.window.addEventListener('drop', handleWindowDrop);

    // --- TOUCH DRAG SUPPORT ---
    let touchDragTimer = null;
    let touchStartItem = null;

    function initTouchSupport() {
        const touchHandler = (e) => {
            const target = e.target.closest('.selectable-item');
            if (!target) return;
            // Prevent drag if touching a button or input
            if (e.target.closest('button') || e.target.closest('input')) return;
            if (!target.draggable && !target.dataset.type) return;

            touchStartItem = target;
            const touch = e.touches[0];

            if (touchDragTimer) clearTimeout(touchDragTimer);
            touchDragTimer = setTimeout(() => startTouchDrag(target, touch), 300);
        };

        const moveHandler = (e) => {
            if (touchDragTimer && !activeDrag) {
                clearTimeout(touchDragTimer);
                touchDragTimer = null;
                touchStartItem = null;
            }
            if (activeDrag && activeDrag.type === 'internal') {
                if (e.cancelable) e.preventDefault();
                const touch = e.touches[0];
                const elementUnder = document.elementFromPoint(touch.clientX, touch.clientY);
                handleItemReorderDragOver({
                    preventDefault: () => { },
                    stopPropagation: () => { },
                    target: elementUnder || document.body,
                    clientX: touch.clientX,
                    clientY: touch.clientY
                });
            }
        };

        const endHandler = (e) => {
            if (touchDragTimer) { clearTimeout(touchDragTimer); touchDragTimer = null; }
            if (activeDrag && activeDrag.type === 'internal') {
                if (e.cancelable) e.preventDefault();
                handleItemReorderDrop({ preventDefault: () => { }, stopPropagation: () => { } });
                if (touchStartItem) {
                    touchStartItem.classList.remove('dragging');
                    touchStartItem.style.pointerEvents = '';
                }
                touchStartItem = null;
                activeDrag = null;
                dragSource = null;
                dropTarget = null;
                resetMarkers();
                document.querySelectorAll('.drop-target-bg').forEach(el => el.classList.remove('drop-target-bg'));
            }
        };

        dom.gridView.addEventListener('touchstart', touchHandler, { passive: true });
        dom.listView.addEventListener('touchstart', touchHandler, { passive: true });
        window.addEventListener('touchmove', moveHandler, { passive: false });
        window.addEventListener('touchend', endHandler);
        window.addEventListener('touchcancel', endHandler);
    }

    function startTouchDrag(target, touch) {
        const id = target.dataset.id;
        if (!state.selected.has(id)) { state.selected.clear(); state.selected.add(id); updateSelectionVisuals(); }
        activeDrag = { type: 'internal' };
        dragSource = { type: target.dataset.type, parentIdx: parseInt(target.dataset.parentIdx ?? target.dataset.idx), pageIdx: target.dataset.pageIdx !== undefined ? parseInt(target.dataset.pageIdx) : null, selectedIds: Array.from(state.selected) };
        target.classList.add('dragging');
        target.style.pointerEvents = 'none';
        const elementUnder = document.elementFromPoint(touch.clientX, touch.clientY);
        handleItemReorderDragOver({ preventDefault: () => { }, stopPropagation: () => { }, target: elementUnder || document.body, clientX: touch.clientX, clientY: touch.clientY });
    }
    initTouchSupport();

    // --- TOUCH GESTURES (ZOOM & PAN) ---
    let gesture = { active: false, startDist: 0, startScale: 1, startCols: 3, startCardSize: 150, startX: 0, startY: 0 };

    window.addEventListener('touchstart', (e) => {
        if (e.touches.length === 2 && !activeDrag) {
            // Cancel potential drag reorder from single touch
            if (touchDragTimer) { clearTimeout(touchDragTimer); touchDragTimer = null; }
            if (touchStartItem) touchStartItem = null;

            gesture.active = true;
            gesture.startDist = Math.hypot(
                e.touches[0].clientX - e.touches[1].clientX,
                e.touches[0].clientY - e.touches[1].clientY
            );
            const centerX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
            const centerY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
            gesture.startX = centerX;
            gesture.startY = centerY;

            if (state.viewer.isOpen) {
                gesture.startScale = state.viewer.scale;
            } else if (state.view === 'grid') {
                gesture.startCols = state.gridCols;
                gesture.startCardSize = state.expandedCardSize;
            }
        }
    }, { passive: false });

    window.addEventListener('touchmove', (e) => {
        if (!gesture.active || e.touches.length !== 2) return;
        if (e.cancelable) e.preventDefault();

        const dist = Math.hypot(
            e.touches[0].clientX - e.touches[1].clientX,
            e.touches[0].clientY - e.touches[1].clientY
        );
        const centerX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
        const centerY = (e.touches[0].clientY + e.touches[1].clientY) / 2;

        if (state.viewer.isOpen) {
            // Viewer Zoom
            const scaleChange = dist / gesture.startDist;
            let newScale = gesture.startScale * scaleChange;
            newScale = Math.max(0.0008, Math.min(newScale, 64.0));

            const oldScale = state.viewer.scale;
            const scaleRatio = newScale / oldScale;
            const rect = dom.viewerViewport.getBoundingClientRect();

            // Calculate the point under the previous center (relative to content)
            const pX = gesture.startX - rect.left + dom.viewerViewport.scrollLeft;
            const pY = gesture.startY - rect.top + dom.viewerViewport.scrollTop;

            setViewerScale(newScale);

            // Adjust scroll to keep that point under the new center
            dom.viewerViewport.scrollLeft = (pX * scaleRatio) - (centerX - rect.left);
            dom.viewerViewport.scrollTop = (pY * scaleRatio) - (centerY - rect.top);

            gesture.startX = centerX;
            gesture.startY = centerY;
        } else if (state.view === 'grid' && state.expandedContainerId !== null) {
            // Expanded PDF Page Card Pinch Zoom
            const scaleChange = dist / gesture.startDist;
            setExpandedCardSize(Math.round(gesture.startCardSize * scaleChange));
        } else if (state.view === 'grid') {
            // Grid Zoom
            const scaleChange = dist / gesture.startDist;
            let newCols = gesture.startCols;

            if (scaleChange > 1.5) newCols = Math.max(1, gesture.startCols - 1);
            else if (scaleChange > 2.0) newCols = Math.max(1, gesture.startCols - 2);
            else if (scaleChange < 0.66) newCols = Math.min(8, gesture.startCols + 1);
            else if (scaleChange < 0.5) newCols = Math.min(8, gesture.startCols + 2);

            if (newCols !== state.gridCols) {
                state.gridCols = newCols;
                persistSettings();
                renderGrid();
            }
        }
    }, { passive: false });

    window.addEventListener('touchend', (e) => {
        if (e.touches.length < 2) {
            gesture.active = false;
        }
    });

    // --- EVENT LISTENERS ---
    dom.fileInput.addEventListener('change', handleBrowserFileSelect);
    window.isViewerSpacePanning = false;

    document.addEventListener('keyup', (e) => {
        if (e.code === 'Space' && window.isViewerSpacePanning) {
            window.isViewerSpacePanning = false;
            if (typeof window.updateToolbarUI === 'function') window.updateToolbarUI();
            if (state.viewer.isOpen) {
                state.viewer.isDragging = false;
                updateViewerCursor();
            }
        }
    });

    document.addEventListener('keydown', (e) => {
        if (state.viewer.isOpen) {
            const isTyping = e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable);
            if (isTyping) return;

            // Space+Drag Panning while annotating
            if (e.code === 'Space' && !e.ctrlKey && !e.metaKey && !e.altKey) {
                e.preventDefault();
                if (!window.isViewerSpacePanning) {
                    window.isViewerSpacePanning = true;
                    const ac = document.getElementById('annot-canvas');
                    if (ac) ac.style.pointerEvents = 'none';
                    dom.viewerViewport.style.cursor = 'grab';
                }
                return;
            }

            // Layered Escape: deselect -> switch to Pointer -> exit annotation mode -> close viewer
            if (e.key === 'Escape') {
                const inAnnot = typeof window.getIsAnnotationMode === 'function' && window.getIsAnnotationMode();
                if (inAnnot && typeof AnnotationState !== 'undefined') {
                    if (AnnotationState.selectedAnnotationId) {
                        AnnotationState.selectedAnnotationId = null;
                        if (typeof window.updateToolbarUI === 'function') window.updateToolbarUI();
                        if (typeof window.renderAnnotations === 'function') window.renderAnnotations();
                        return;
                    }
                    if (AnnotationState.currentActiveTool !== 'POINTER') {
                        if (typeof window.setActiveTool === 'function') window.setActiveTool('POINTER');
                        return;
                    }
                    if (typeof window.toggleAnnotationMode === 'function') window.toggleAnnotationMode(false);
                    return;
                }
                closeViewer();
                return;
            }

            // Copy Annotated Image (Ctrl+C / Cmd+C)
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
                e.preventDefault();
                if (typeof window.copyAnnotatedImage === 'function') window.copyAnnotatedImage();
                return;
            }

            // Duplicate selected annotation (Ctrl+D / Cmd+D)
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'd') {
                if (typeof AnnotationState !== 'undefined' && AnnotationState.selectedAnnotationId && typeof window.annotDuplicateSelected === 'function') {
                    e.preventDefault();
                    window.annotDuplicateSelected();
                    return;
                }
            }

            // Undo / Redo for Annotations
            if ((e.ctrlKey || e.metaKey)) {
                if (e.key.toLowerCase() === 'z') { e.preventDefault(); if (window.annotUndo) window.annotUndo(); return; }
                if (e.key.toLowerCase() === 'y') { e.preventDefault(); if (window.annotRedo) window.annotRedo(); return; }
            }

            // Delete annotation if selected
            if ((e.key === 'Delete' || e.key === 'Backspace')) {
                if (window.annotDeleteSelected) window.annotDeleteSelected();
                return;
            }

            // Nudge selected annotation with Arrow keys, otherwise switch pages
            if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
                if (typeof AnnotationState !== 'undefined' && AnnotationState.selectedAnnotationId && typeof window.annotNudgeSelected === 'function') {
                    e.preventDefault();
                    const step = e.shiftKey ? 10 : 1;
                    const dx = e.key === 'ArrowLeft' ? -step : (e.key === 'ArrowRight' ? step : 0);
                    const dy = e.key === 'ArrowUp' ? -step : (e.key === 'ArrowDown' ? step : 0);
                    window.annotNudgeSelected(dx, dy);
                    return;
                }
                if (e.key === 'ArrowLeft') viewerPrevPage();
                if (e.key === 'ArrowRight') viewerNextPage();
                return;
            }

            if (e.key === '+' || (e.ctrlKey && e.key === '=')) { e.preventDefault(); viewerZoomIn(); return; }
            if (e.key === '-' || (e.ctrlKey && e.key === '-')) { e.preventDefault(); viewerZoomOut(); return; }
            if ((e.key === '0' || e.key === 'Numpad0') && (e.ctrlKey || e.metaKey)) { e.preventDefault(); setViewerScale(1.0); return; }

            // Single-key tool shortcuts in annotation mode (no modifiers)
            if (!e.ctrlKey && !e.metaKey && !e.altKey) {
                const k = e.key.toLowerCase();
                const inAnnot = typeof window.getIsAnnotationMode === 'function' && window.getIsAnnotationMode();
                if (inAnnot) {
                    if (k === 'v' && window.setActiveTool) { e.preventDefault(); window.setActiveTool('POINTER'); return; }
                    if (k === 'p' && window.setActiveTool) { e.preventDefault(); window.setActiveTool('PEN'); return; }
                    if (k === 'h' && window.setActiveTool) { e.preventDefault(); window.setActiveTool('HIGHLIGHTER'); return; }
                    if (k === 'a' && window.setShapeType) { e.preventDefault(); window.setShapeType('ARROW'); return; }
                    if (k === 'r' && window.setShapeType) { e.preventDefault(); window.setShapeType('RECTANGLE'); return; }
                    if (k === 'o' && window.setShapeType) { e.preventDefault(); window.setShapeType('ELLIPSE'); return; }
                    if (k === 't' && window.setTextType) { e.preventDefault(); window.setTextType('TEXT'); return; }
                    if (k === 'c' && window.setTextType) { e.preventDefault(); window.setTextType('TEXT_CALLOUT'); return; }
                    if (k === 'b' && window.setActiveTool) { e.preventDefault(); window.setActiveTool('BLUR'); return; }
                    if (k === 'n' && window.setActiveTool) { e.preventDefault(); window.setActiveTool('STEP'); return; }
                    if (k === 'e' && window.setActiveTool) { e.preventDefault(); window.setActiveTool('ERASER'); return; }
                }
                if (k === 'w') { e.preventDefault(); viewerFitToWidth(); return; }
                if (k === 'f') { e.preventDefault(); viewerFitPage(); return; }
            }
            return; // Block other shortcuts when viewer is open
        }

        if (e.key === 'Tab') {
            e.preventDefault();
            switchView(state.view === 'grid' ? 'list' : 'grid');
            return;
        }

        // Modal Handling
        if (!dom.resetModal.classList.contains('hidden')) {
            const buttons = dom.resetModal.querySelectorAll('button');
            if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                e.preventDefault();
                if (document.activeElement === buttons[0]) buttons[1].focus();
                else buttons[0].focus();
            } else if (e.key === 'Enter') {
                e.preventDefault();
                if (document.activeElement === buttons[0] || document.activeElement === buttons[1]) {
                    document.activeElement.click();
                }
            } else if (e.key === 'Escape') {
                e.preventDefault();
                closeResetModal();
            }
            return;
        }

        if (dom.exportSummaryModal && !dom.exportSummaryModal.classList.contains('hidden')) {
            if (e.key === 'Escape' || e.key === 'Enter') {
                e.preventDefault();
                closeExportSummaryModal();
            }
            return;
        }

        if (dom.exportModal && !dom.exportModal.classList.contains('hidden')) {
            if (e.key === 'Escape') {
                e.preventDefault();
                closeExportModal();
            }
            return;
        }

        if (!dom.messageModal.classList.contains('hidden')) {
            if (e.key === 'Enter' || e.key === 'Escape') {
                e.preventDefault();
                closeMessageModal();
            }
            return;
        }

        // Input protection
        if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT') return;

        // Delete
        if ((e.key === 'Delete' || e.key === 'Backspace') && state.selected.size > 0) {
            e.preventDefault();
            deleteSelected();
            return;
        }

        // Undo / Redo
        if ((e.ctrlKey || e.metaKey)) {
            if (e.key === 'z') { e.preventDefault(); undo(); return; }
            else if (e.key === 'y') { e.preventDefault(); redo(); return; }
        }

        // --- NEW KEYBOARD CONTROLS ---

        // Ctrl + Shift + R > Reset
        if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'r') {
            e.preventDefault();
            resetApp();
            return;
        }

        // Ctrl + R > Rotate page (Selected)
        if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === 'r') {
            e.preventDefault();
            rotateSelected();
            return;
        }

        // Ctrl + D > Duplicate
        if (e.ctrlKey && e.key.toLowerCase() === 'd') {
            e.preventDefault();
            if (state.lastSelectedId) duplicateItem(state.lastSelectedId);
            return;
        }

        // Ctrl + O > Add Files
        if (e.ctrlKey && e.key.toLowerCase() === 'o') {
            e.preventDefault();
            handleAddFiles();
            return;
        }

        // Ctrl + S > Export
        if (e.ctrlKey && e.key.toLowerCase() === 's') {
            e.preventDefault();
            exportPdf();
            return;
        }

        // Ctrl + G > Group Selected
        if (e.ctrlKey && e.key.toLowerCase() === 'g') {
            e.preventDefault();
            groupSelected();
            return;
        }

        // Ctrl + Arrows > Move page to next or previous
        if (e.ctrlKey && e.key.startsWith('Arrow')) {
            e.preventDefault();
            const dir = (e.key === 'ArrowRight' || e.key === 'ArrowDown') ? 1 : -1;
            moveSelected(dir);
            return;
        }

        // Arrows > Select next item (Linear navigation)
        if (!e.ctrlKey && !e.altKey && !e.metaKey && e.key.startsWith('Arrow')) {
            e.preventDefault();

            if (state.view === 'grid' && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
                navigateGrid(e.key, e.shiftKey);
                return;
            }

            const dir = (e.key === 'ArrowRight' || e.key === 'ArrowDown') ? 1 : -1;
            navigateSelection(dir, e.shiftKey);
            return;
        }
    });

    document.addEventListener('paste', async (e) => {
        if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;

        if (e.clipboardData && e.clipboardData.files.length > 0) {
            e.preventDefault();
            const files = Array.from(e.clipboardData.files);
            const prevCount = state.items.length;
            let pastedRawScreenshot = false;

            const makeScreenshotName = (ext) => {
                const now = new Date();
                const pad = n => String(n).padStart(2, '0');
                const base = `Screenshot_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
                let candidate = `${base}.${ext}`;
                let counter = 2;
                while (state.items.some(it => it.name === candidate)) {
                    candidate = `${base}_${counter++}.${ext}`;
                }
                return candidate;
            };

            if (isElectron) {
                const inputs = [];
                for (const f of files) {
                    if (f.path) {
                        if (!state.items.some(item => item.name === f.name)) inputs.push(f.path);
                    } else {
                        try {
                            const buffer = Buffer.from(await f.arrayBuffer());
                            const ext = (f.type && f.type.includes('/')) ? f.type.split('/')[1] : 'png';
                            const friendlyName = makeScreenshotName(ext);
                            const tempPath = path.join(os.tmpdir(), friendlyName);
                            fs.writeFileSync(tempPath, buffer);
                            inputs.push(tempPath);
                            pastedRawScreenshot = true;
                        } catch (err) { console.error("Paste error:", err); }
                    }
                }
                if (inputs.length > 0) await processFiles(inputs, 'electron');
            } else {
                const valid = files.filter(f => !state.items.some(item => item.name === f.name));
                if (valid.some(f => !f.name || f.name === 'image.png')) pastedRawScreenshot = true;
                if (valid.length > 0) await processFiles(valid, 'browser');
            }

            if (pastedRawScreenshot && state.items.length > prevCount) {
                const newestItem = state.items[state.items.length - 1];
                const newestPageId = newestItem && newestItem.pages && newestItem.pages[0] ? newestItem.pages[0].id : null;
                if (newestPageId) {
                    if (state.autoAnnotatePaste) {
                        await openViewer(newestPageId);
                        if (window.toggleAnnotationMode) window.toggleAnnotationMode(true);
                    } else {
                        showToast('Screenshot added', 'Annotate', async () => {
                            await openViewer(newestPageId);
                            if (window.toggleAnnotationMode) window.toggleAnnotationMode(true);
                        }, 5000);
                    }
                }
            }
        }
    });

    document.addEventListener('click', (e) => {
        hideContextMenus();
        if (!dom.settingsModal.classList.contains('hidden')) {
            if (!dom.settingsModal.contains(e.target) && !document.getElementById('btn-settings').contains(e.target)) {
                dom.settingsModal.classList.add('hidden');
            }
        }
        if (!dom.helpModal.classList.contains('hidden')) {
            if (!dom.helpModal.contains(e.target) && !document.getElementById('btn-help').contains(e.target)) {
                dom.helpModal.classList.add('hidden');
            }
        }
        const am = document.getElementById('about-modal');
        if (am && !am.classList.contains('hidden')) {
            const btn = document.getElementById('btn-about');
            if (!am.contains(e.target) && (!btn || !btn.contains(e.target))) {
                am.classList.add('hidden');
            }
        }
    });

    document.addEventListener('contextmenu', (e) => {
        if (state.view === 'list') {
            const listCtx = document.getElementById('list-context-menu');
            if (listCtx) {
                e.preventDefault();
                listCtx.style.left = `${e.pageX}px`;
                listCtx.style.top = `${e.pageY}px`;
                listCtx.classList.remove('hidden');
            }
        }
    });

    // --- GRID DENSITY & RESIZE HANDLING ---
    function updateGridDensity() {
        if (state.view !== 'grid') return;
        const width = dom.gridView.clientWidth;
        if (width === 0) return;
        const colWidth = width / state.gridCols;
        const hide = colWidth < 240;
        dom.gridView.querySelectorAll('.item-name').forEach(el => {
            el.classList.toggle('hidden', hide);
        });
        dom.gridView.querySelectorAll('.item-icon').forEach(el => {
            el.classList.toggle('hidden', hide);
        });
        const hideInfo = colWidth < 200;
        dom.gridView.querySelectorAll('.item-info').forEach(el => {
            el.classList.toggle('hidden', hideInfo);
        });
    }
    window.addEventListener('resize', updateGridDensity);

    document.addEventListener('wheel', (e) => {
        // 1. Viewer Mode: Handle Zoom, Prevent ALL other scrolling
        if (state.viewer.isOpen) {
            e.preventDefault();
            e.stopPropagation();

            // Only zoom if hovering the viewport (not toolbar)
            if (dom.viewerViewport.contains(e.target)) {
                const deltaVal = e.deltaY !== 0 ? e.deltaY : e.deltaX;
                if (deltaVal === 0) return;

                const rect = dom.viewerContent.getBoundingClientRect();
                if (rect.width === 0 || rect.height === 0) return;
                const viewportRect = dom.viewerViewport.getBoundingClientRect();

                // Calculate mouse position relative to the content
                const offsetX = e.clientX - rect.left;
                const offsetY = e.clientY - rect.top;

                // Calculate relative position (unclamped to allow zooming towards outside)
                const percX = offsetX / rect.width;
                const percY = offsetY / rect.height;

                // Enhanced Zoom: Smooth exponential zoom
                const zoomIntensity = 0.0015;
                const oldScale = state.viewer.scale;

                // Clamp delta to avoid massive jumps on fast scroll
                const clampedDelta = Math.max(-200, Math.min(200, deltaVal));

                let newScale = oldScale * Math.exp(-clampedDelta * zoomIntensity);
                newScale = Math.max(0.0008, Math.min(newScale, 64.0));

                // Prevent drift at limits
                if (Math.abs(newScale - oldScale) < 0.00001) return;

                setViewerScale(newScale);

                // Force reflow to ensure the browser acknowledges the new size for scrolling
                // This prevents the scroll position from being clamped to the old, smaller size
                dom.viewerContent.offsetHeight;

                // Calculate new dimensions based on base dims (Source of Truth) to prevent drift
                const rotation = state.viewer.rotation || 0;
                const isRotated = rotation % 180 !== 0;
                const baseW = isRotated ? viewerBaseDims.h : viewerBaseDims.w;
                const baseH = isRotated ? viewerBaseDims.w : viewerBaseDims.h;

                const newWidth = baseW * newScale;
                const newHeight = baseH * newScale;

                // Adjust scroll to keep the point under the mouse
                // We calculate a 'virtual' scroll position that accounts for CSS centering (margin: auto)
                const viewportW = dom.viewerViewport.clientWidth;
                const viewportH = dom.viewerViewport.clientHeight;

                let oldScrollX = dom.viewerViewport.scrollLeft;
                let oldScrollY = dom.viewerViewport.scrollTop;

                if (rect.width < viewportW) oldScrollX = -(viewportW - rect.width) / 2;
                if (rect.height < viewportH) oldScrollY = -(viewportH - rect.height) / 2;

                dom.viewerViewport.scrollLeft = oldScrollX + percX * (newWidth - rect.width);
                dom.viewerViewport.scrollTop = oldScrollY + percY * (newHeight - rect.height);
            }
            return;
        }

        // 2. Grid View: Ctrl+Scroll to zoom expanded PDF cards (when expanded) or outer grid
        if (e.ctrlKey && state.view === 'grid') {
            e.preventDefault();
            if (state.expandedContainerId !== null) {
                zoomExpandedPages(e.deltaY < 0 ? 30 : -30);
                return;
            }
            if (e.deltaY < 0) {
                state.gridCols = Math.max(1, state.gridCols - 1);
            } else {
                const nextCols = state.gridCols + 1;
                // Limit scaling: Don't allow columns to get smaller than ~140px
                if (dom.gridView.clientWidth / nextCols < 140) return;
                state.gridCols = Math.min(8, nextCols);
            }
            persistSettings();
            renderGrid();
        }
    }, { passive: false });

    const EXPANDED_CARD_MIN = 100;
    const EXPANDED_CARD_MAX = 440;

    function setExpandedCardSize(newSize) {
        const clamped = Math.max(EXPANDED_CARD_MIN, Math.min(EXPANDED_CARD_MAX, newSize));
        if (clamped === state.expandedCardSize) return;
        state.expandedCardSize = clamped;

        const expandedBody = dom.gridView.querySelector('.grid-container-body[data-expanded="true"]');
        if (expandedBody) {
            expandedBody.style.gridTemplateColumns = `repeat(auto-fill, minmax(min(${clamped}px, 100%), 1fr))`;
            expandedBody.classList.toggle('gap-3', clamped >= 180);
            expandedBody.classList.toggle('gap-2', clamped < 180);
        }

        const btnOut = document.getElementById('btn-expanded-zoom-out');
        const btnIn = document.getElementById('btn-expanded-zoom-in');
        if (btnOut) btnOut.disabled = clamped <= EXPANDED_CARD_MIN;
        if (btnIn) btnIn.disabled = clamped >= EXPANDED_CARD_MAX;

        persistSettings();
    }

    window.zoomExpandedPages = function (delta, e) {
        if (e) e.stopPropagation();
        setExpandedCardSize((state.expandedCardSize || 150) + delta);
    };

    // --- PERSISTENCE FUNCTIONS ---
    function persistSettings() {
        localStorage.setItem('combine-app-settings', JSON.stringify({
            theme: state.theme, view: state.view, resizeToFit: state.resizeToFit, gridCols: state.gridCols, expandedCardSize: state.expandedCardSize, keepExpanded: state.keepExpanded, autoAnnotatePaste: state.autoAnnotatePaste
        }));
    }

    function saveExportPrefs() {
        try {
            localStorage.setItem('combine-export-prefs', JSON.stringify(exportPrefs));
        } catch (_) { }
    }

    window.toggleKeepExpanded = function () {
        state.keepExpanded = document.getElementById('keep-expanded-chk').checked;
        persistSettings();
    }

    window.toggleAutoAnnotatePaste = function () {
        const chk = document.getElementById('auto-annotate-paste-chk');
        state.autoAnnotatePaste = chk ? chk.checked : false;
        persistSettings();
    }

    let _toastTimer = null;
    function showToast(message, actionLabel = null, actionCallback = null, duration = 2600) {
        const toast = document.getElementById('app-toast');
        const msgEl = document.getElementById('app-toast-msg');
        const actEl = document.getElementById('app-toast-action');
        if (!toast || !msgEl) return;

        if (_toastTimer) { clearTimeout(_toastTimer); _toastTimer = null; }
        msgEl.textContent = message;

        if (actEl) {
            if (actionLabel && typeof actionCallback === 'function') {
                actEl.textContent = actionLabel;
                actEl.classList.remove('hidden');
                actEl.onclick = () => {
                    toast.classList.remove('toast-visible');
                    toast.classList.add('toast-hidden');
                    actionCallback();
                };
            } else {
                actEl.classList.add('hidden');
                actEl.onclick = null;
            }
        }

        toast.classList.remove('toast-hidden');
        toast.classList.add('toast-visible');

        _toastTimer = setTimeout(() => {
            toast.classList.remove('toast-visible');
            toast.classList.add('toast-hidden');
        }, duration);
    }
    window.showToast = showToast;

    // --- HISTORY MANAGEMENT ---
    function getSnapshot() {
        return JSON.stringify(state.items.map(item => {
            const { pages, ...restItem } = item;
            const cleanPages = pages.map(p => {
                const { thumbSrc, ...restPage } = p;
                return restPage;
            });
            return { ...restItem, pages: cleanPages };
        }));
    }

    function saveState() {
        state.history.push(getSnapshot());
        state.future = [];
        if (state.history.length > 50) state.history.shift();
        updateToolbarState();
    }

    function applyState(itemsJson) {
        state.selected.clear();
        state.lastSelectedId = null;
        state.items = JSON.parse(itemsJson);
        render();
        updateToolbarState();
    }

    window.undo = function () {
        if (state.history.length <= 1) return;
        state.future.push(getSnapshot());
        const previousState = state.history.pop();
        applyState(previousState);
    }

    window.redo = function () {
        if (state.future.length === 0) return;
        state.history.push(getSnapshot());
        const nextState = state.future.pop();
        applyState(nextState);
    }

    function updateToolbarState() {
        document.getElementById('undo-btn').disabled = state.history.length <= 1;
        document.getElementById('redo-btn').disabled = state.future.length === 0;
    }

    // --- FILE HANDLING ---
    window.handleAddFiles = async function () {
        saveState();
        const initialItemCount = state.items.length;
        let filesProcessed = false;

        if (isElectron) {
            try {
                const paths = await ipcRenderer.invoke('select-files');
                if (paths && paths.length > 0) {
                    await processFiles(paths, 'electron');
                    filesProcessed = true;
                }
            } catch (e) {
                console.error(e);
                showMessageModal("Error", e.message, true);
            }
        } else {
            dom.fileInput.click();
        }

        if (!filesProcessed && state.items.length === initialItemCount) {
            if (state.history.length > 1) state.history.pop();
            else if (state.history.length === 1 && initialItemCount === 0) { state.history = []; state.history.push(JSON.stringify(state.items)); }
            updateToolbarState();
        }
    }

    function handleBrowserFileSelect(e) {
        const files = Array.from(e.target.files);
        if (files.length > 0) processFiles(files, 'browser').then(() => { e.target.value = ''; });
    }

    async function processFiles(inputs, source) {
        if (inputs.length === 0) return;

        const initialItemCount = state.items.length;

        for (const input of inputs) {
            let filePath, fileName, pageCount, type;

            if (source === 'electron') {
                try {
                    filePath = input;
                    fileName = filePath.split(/[/\\]/).pop();

                    let pdfDoc = pdfDocCache[filePath];
                    if (!pdfDoc) {
                        const loadingTask = pdfjsLib.getDocument(filePath);
                        pdfDoc = await loadingTask.promise;
                        pdfDocCache[filePath] = pdfDoc; // Cache the document
                    }
                    pageCount = pdfDoc.numPages;
                    // Determine type based on file extension as a robust fallback
                    const extension = fileName.split('.').pop().toLowerCase();
                    type = ['pdf'].includes(extension) ? 'file' : 'img';
                } catch (e) {
                    console.error("Fallback scanning for:", input, e);
                    // Fallback for non-PDFs or if scan fails
                    pageCount = 1;
                    type = 'img';
                }
            } else {
                filePath = URL.createObjectURL(input);
                fileName = input.name;
                type = input.type.includes('pdf') ? 'file' : 'img';
                let pdfDoc = pdfDocCache[filePath];
                if (!pdfDoc) {
                    const loadingTask = pdfjsLib.getDocument(filePath);
                    pdfDoc = await loadingTask.promise;
                    pdfDocCache[filePath] = pdfDoc; // Cache the document
                }
                pageCount = pdfDoc.numPages;
            }

            const fileId = 'f_' + Date.now() + Math.random().toString(36).substr(2, 9);
            const colors = [
                'bg-red-500', 'bg-blue-500', 'bg-green-500', 'bg-purple-500', 'bg-orange-500',
                'bg-pink-500', 'bg-teal-500', 'bg-indigo-500', 'bg-yellow-500', 'bg-cyan-500',
                'bg-lime-500', 'bg-fuchsia-500', 'bg-amber-500', 'bg-emerald-500', 'bg-rose-500',
                'bg-sky-500', 'bg-violet-500', 'bg-stone-500', 'bg-slate-500', 'bg-neutral-500'
            ];
            const thumbBgs = [
                'bg-red-50', 'bg-blue-50', 'bg-green-50', 'bg-purple-50', 'bg-orange-50',
                'bg-pink-50', 'bg-teal-50', 'bg-indigo-50', 'bg-yellow-50', 'bg-cyan-50',
                'bg-lime-50', 'bg-fuchsia-50', 'bg-amber-50', 'bg-emerald-50', 'bg-rose-50',
                'bg-sky-50', 'bg-violet-50', 'bg-stone-50', 'bg-slate-50', 'bg-neutral-50'
            ];
            const colorIdx = state.items.length % colors.length;
            const isSingle = pageCount === 1;
            const defaultColor = isSingle ? 'bg-slate-400' : colors[colorIdx];
            const defaultThumbBg = isSingle ? 'bg-slate-50' : thumbBgs[colorIdx];

            const newPages = [];
            for (let i = 0; i < pageCount; i++) {
                newPages.push({
                    id: fileId + '_p' + i,
                    name: type === 'file' ? `Page ${i + 1}` : fileName,
                    type: type,
                    rot: 0,
                    originalFileId: fileId,
                    originalIndex: i,
                    path: filePath,
                    originalColor: defaultColor,
                    originalThumbBg: defaultThumbBg
                });
            }

            if (newPages.length > 0) {
                state.items.push({
                    id: fileId, type: type, name: fileName, path: filePath,
                    expanded: true, isMultiPage: type === 'file',
                    color: defaultColor, thumbBg: defaultThumbBg,
                    pages: newPages
                });
            }
        }
        if (state.items.length > initialItemCount) {
            saveState(); render();
        }
    }

    window.electronProcessFiles = processFiles;
    if (pendingFiles.length > 0) {
        processFiles(pendingFiles, 'electron');
        pendingFiles = [];
    }

    // --- EXPORT LOGIC ---
    function collectExportScopeData(scope) {
        const pages = [];
        const groupIds = new Set();
        let blurCount = 0;

        state.items.forEach(item => {
            if (!item || !item.pages || item.pages.length === 0) return;
            const itemSelected = scope === 'all' || state.selected.has(item.id);

            item.pages.forEach(p => {
                if (itemSelected || state.selected.has(p.id)) {
                    pages.push({
                        page: p,
                        parentName: item.name,
                        parentId: item.id
                    });
                    groupIds.add(item.id);
                    if (p.annotationData && Array.isArray(p.annotationData.nodes)) {
                        p.annotationData.nodes.forEach(n => {
                            if (n && n.type === 'BLUR') blurCount++;
                        });
                    }
                }
            });
        });

        return {
            pages,
            topLevelGroupCount: groupIds.size,
            blurCount
        };
    }

    function formatFileSize(bytes) {
        if (bytes === null || bytes === undefined || isNaN(bytes) || bytes < 0) return '—';
        if (bytes < 1024) return `${bytes} B`;
        const kb = bytes / 1024;
        if (kb < 1024) return `${kb.toFixed(1)} KB`;
        const mb = kb / 1024;
        if (mb < 1024) return `${mb.toFixed(2)} MB`;
        return `${(mb / 1024).toFixed(2)} GB`;
    }

    function setAccordionOpen(name, isOpen) {
        const body = document.getElementById(`export-${name}-body`);
        const chevron = document.getElementById(`export-${name}-chevron`);
        if (!body || !chevron) return;
        body.classList.toggle('hidden', !isOpen);
        chevron.style.transform = isOpen ? 'rotate(180deg)' : '';
    }

    window.toggleExportAccordion = function (name) {
        const body = document.getElementById(`export-${name}-body`);
        if (!body) return;
        setAccordionOpen(name, body.classList.contains('hidden'));
    };

    window.toggleExportPasswordVisibility = function () {
        const input = document.getElementById('export-password');
        const eye = document.getElementById('export-password-eye');
        if (!input || !eye) return;
        const showing = input.type === 'text';
        input.type = showing ? 'password' : 'text';
        eye.className = showing ? 'fas fa-eye text-xs' : 'fas fa-eye-slash text-xs';
    };

    window.updateExportAccordionBadges = function () {
        const mode = document.getElementById('export-mode')?.value || 'merge';
        const isImages = mode === 'images';

        // Security badge
        const secBadge = document.getElementById('export-security-badge');
        if (secBadge) {
            const tags = [];
            const pwd = document.getElementById('export-password')?.value || '';
            const redactBlur = document.getElementById('export-redact-blur-chk')?.checked ?? true;
            if (!isImages && pwd.length > 0) tags.push('Password');
            if (!redactBlur) tags.push('Redaction Off');
            if (tags.length > 0) {
                secBadge.textContent = tags.join(' · ');
                secBadge.classList.remove('hidden');
            } else {
                secBadge.classList.add('hidden');
            }
        }

        // Metadata badge
        const metaBadge = document.getElementById('export-metadata-badge');
        if (metaBadge) {
            const strip = document.getElementById('export-strip-meta-chk')?.checked ?? false;
            const hasCustomMeta = ['export-meta-title', 'export-meta-author', 'export-meta-subject', 'export-meta-keywords']
                .some(id => (document.getElementById(id)?.value || '').trim().length > 0);
            if (strip) {
                metaBadge.textContent = 'Stripped';
                metaBadge.classList.remove('hidden');
            } else if (hasCustomMeta) {
                metaBadge.textContent = 'Custom';
                metaBadge.classList.remove('hidden');
            } else {
                metaBadge.classList.add('hidden');
            }
        }
    };

    window.setExportScope = function (scope) {
        if (scope === 'selected') {
            const selData = collectExportScopeData('selected');
            if (selData.pages.length === 0) return;
        }
        exportScope = scope === 'selected' ? 'selected' : 'all';
        syncExportModalUI(false);
    };

    window.setExportFitMode = function (fitMode) {
        exportPrefs.fitMode = fitMode === 'sheet' ? 'sheet' : 'width';
        saveExportPrefs();
        syncExportModalUI(false);
    };

    function syncExportModalUI(readInputs = true) {
        const modeSelect = document.getElementById('export-mode');
        const batchOption = document.getElementById('export-batch-option');
        const batchWarning = document.getElementById('batch-warning');
        const zipRow = document.getElementById('export-zip-row');
        const zipChk = document.getElementById('export-zip-chk');

        const imageOptions = document.getElementById('export-image-options');
        const imageFormatSel = document.getElementById('export-image-format');
        const imageDpiPresetSel = document.getElementById('export-image-dpi-preset');
        const imageCustomDpiRow = document.getElementById('export-image-custom-dpi-row');
        const imageCustomDpiInput = document.getElementById('export-image-custom-dpi');
        const imageQualityRow = document.getElementById('export-image-quality-row');
        const imageQualityInput = document.getElementById('export-image-quality');
        const imageQualityVal = document.getElementById('export-image-quality-val');

        const pdfOptions = document.getElementById('export-pdf-options');
        const pageSizeSel = document.getElementById('export-page-size');
        const fitModePanel = document.getElementById('export-fit-mode-panel');
        const fitWidthBtn = document.getElementById('export-fit-width');
        const fitSheetBtn = document.getElementById('export-fit-sheet');
        const fitModeHint = document.getElementById('export-fit-mode-hint');

        const compPresetSel = document.getElementById('export-compression-preset');
        const customCompPanel = document.getElementById('export-custom-compression-panel');
        const triggerDpiInput = document.getElementById('opt-trigger-dpi');
        const targetDpiInput = document.getElementById('opt-target-dpi');
        const jpegQualityInput = document.getElementById('opt-jpeg-quality');

        const bookmarksRow = document.getElementById('export-bookmarks-row');
        const bookmarksChk = document.getElementById('export-bookmarks-chk');
        const bookmarksHint = document.getElementById('export-bookmarks-hint');

        const passwordBlock = document.getElementById('export-password-block');
        const redactChk = document.getElementById('export-redact-blur-chk');
        const redactHint = document.getElementById('export-redact-hint');

        const metaAccordion = document.getElementById('export-metadata-accordion');
        const stripMetaChk = document.getElementById('export-strip-meta-chk');
        const metaFields = document.getElementById('export-meta-fields');

        const scopeAllBtn = document.getElementById('export-scope-all');
        const scopeSelBtn = document.getElementById('export-scope-selected');
        const scopeAllCount = document.getElementById('export-scope-all-count');
        const scopeSelCount = document.getElementById('export-scope-selected-count');

        if (readInputs) {
            if (modeSelect) exportPrefs.mode = modeSelect.value;
            if (zipChk) exportPrefs.zipOutput = zipChk.checked;
            if (imageFormatSel) exportPrefs.imageFormat = imageFormatSel.value;
            if (imageDpiPresetSel) exportPrefs.imageDpiPreset = imageDpiPresetSel.value;
            if (imageCustomDpiInput) exportPrefs.imageCustomDpi = parseInt(imageCustomDpiInput.value, 10) || 200;
            if (imageQualityInput) exportPrefs.imageQuality = parseInt(imageQualityInput.value, 10) || 90;
            if (pageSizeSel) exportPrefs.pageSize = pageSizeSel.value;
            if (compPresetSel) exportPrefs.compressionPreset = compPresetSel.value;
            if (triggerDpiInput) exportPrefs.triggerDpi = parseInt(triggerDpiInput.value, 10) || 300;
            if (targetDpiInput) exportPrefs.targetDpi = parseInt(targetDpiInput.value, 10) || 150;
            if (jpegQualityInput) exportPrefs.jpegQuality = parseInt(jpegQualityInput.value, 10) || 85;
            if (bookmarksChk && !bookmarksChk.disabled) exportPrefs.bookmarks = bookmarksChk.checked;
            if (redactChk) exportPrefs.redactBlur = redactChk.checked;
            if (stripMetaChk) exportPrefs.stripMetadata = stripMetaChk.checked;
            state.resizeToFit = exportPrefs.pageSize !== 'original';
            saveExportPrefs();
        }

        // Scope counts & buttons
        const allData = collectExportScopeData('all');
        const selData = collectExportScopeData('selected');
        const activeData = exportScope === 'selected' && selData.pages.length > 0 ? selData : allData;
        if (exportScope === 'selected' && selData.pages.length === 0) exportScope = 'all';

        if (scopeAllCount) scopeAllCount.textContent = `(${allData.pages.length} ${allData.pages.length === 1 ? 'page' : 'pages'})`;
        if (scopeSelCount) scopeSelCount.textContent = `(${selData.pages.length} ${selData.pages.length === 1 ? 'page' : 'pages'})`;
        if (scopeSelBtn) scopeSelBtn.disabled = selData.pages.length === 0;
        if (scopeAllBtn) scopeAllBtn.classList.toggle('active', exportScope === 'all');
        if (scopeSelBtn) scopeSelBtn.classList.toggle('active', exportScope === 'selected');

        // Batch eligibility
        const multiGroups = activeData.topLevelGroupCount > 1;
        if (batchOption) batchOption.disabled = !multiGroups;
        if (!multiGroups && modeSelect && modeSelect.value === 'batch') {
            modeSelect.value = 'merge';
            exportPrefs.mode = 'merge';
            saveExportPrefs();
        }
        if (batchWarning) batchWarning.classList.toggle('hidden', multiGroups);

        const mode = modeSelect ? modeSelect.value : 'merge';
        const isImages = mode === 'images';
        const isMultiFile = mode === 'batch' || mode === 'split' || mode === 'images';

        if (zipRow) zipRow.classList.toggle('hidden', !isMultiFile);
        if (imageOptions) imageOptions.classList.toggle('hidden', !isImages);
        if (pdfOptions) pdfOptions.classList.toggle('hidden', isImages);
        if (passwordBlock) passwordBlock.classList.toggle('hidden', isImages);
        if (metaAccordion) metaAccordion.classList.toggle('hidden', isImages);

        // Image sub-options
        if (imageCustomDpiRow && imageDpiPresetSel) {
            imageCustomDpiRow.classList.toggle('hidden', imageDpiPresetSel.value !== 'custom');
        }
        if (imageQualityRow && imageFormatSel) {
            const showQual = imageFormatSel.value === 'jpg' || imageFormatSel.value === 'webp';
            imageQualityRow.classList.toggle('hidden', !showQual);
        }
        if (imageQualityVal && imageQualityInput) {
            imageQualityVal.textContent = `${imageQualityInput.value}%`;
        }

        // Page sizing sub-options
        const pageSize = pageSizeSel ? pageSizeSel.value : 'original';
        if (fitModePanel) fitModePanel.classList.toggle('hidden', pageSize === 'original');
        if (fitWidthBtn) fitWidthBtn.classList.toggle('active', exportPrefs.fitMode !== 'sheet');
        if (fitSheetBtn) fitSheetBtn.classList.toggle('active', exportPrefs.fitMode === 'sheet');
        if (fitModeHint) {
            fitModeHint.textContent = exportPrefs.fitMode === 'sheet'
                ? 'Centers each page onto a uniform sheet (auto-matching portrait/landscape) for clean printing.'
                : 'Scales every page to the target width while preserving its original aspect ratio.';
        }

        // Compression sub-options
        const compPreset = compPresetSel ? compPresetSel.value : 'none';
        if (customCompPanel) customCompPanel.classList.toggle('hidden', compPreset !== 'custom');

        // Bookmarks (Merge mode)
        if (bookmarksRow) bookmarksRow.classList.toggle('hidden', mode !== 'merge');
        if (bookmarksChk) {
            if (!multiGroups) {
                bookmarksChk.disabled = true;
                bookmarksChk.checked = false;
                if (bookmarksHint) bookmarksHint.textContent = 'Available when merging 2+ top-level files or groups.';
            } else {
                bookmarksChk.disabled = false;
                bookmarksChk.checked = !!exportPrefs.bookmarks;
                if (bookmarksHint) bookmarksHint.textContent = 'Preserves existing source PDF bookmarks nested underneath.';
            }
        }

        // Blur redaction hint
        if (redactHint) {
            if (activeData.blurCount > 0) {
                redactHint.textContent = `${activeData.blurCount} blurred ${activeData.blurCount === 1 ? 'region' : 'regions'} detected in scope — underlying PDF text & pixels will be permanently removed.`;
            } else {
                redactHint.textContent = 'Destroys underlying PDF text and pixels under Blur annotations before placing the mosaic.';
            }
        }

        // Metadata strip state
        const stripMeta = stripMetaChk ? stripMetaChk.checked : false;
        if (metaFields) {
            metaFields.classList.toggle('opacity-40', stripMeta);
            metaFields.classList.toggle('pointer-events-none', stripMeta);
            metaFields.querySelectorAll('input').forEach(inp => { inp.disabled = stripMeta; });
        }

        // Primary button label
        const exportBtnLabel = document.getElementById('btn-final-export-label');
        if (exportBtnLabel) {
            const zipOn = isMultiFile && zipChk && zipChk.checked;
            if (zipOn) exportBtnLabel.textContent = 'Export ZIP';
            else if (mode === 'merge') exportBtnLabel.textContent = 'Export PDF';
            else if (mode === 'batch') exportBtnLabel.textContent = 'Export Batch PDFs';
            else if (mode === 'split') exportBtnLabel.textContent = 'Split into PDFs';
            else if (mode === 'images') {
                const fmt = (imageFormatSel?.value || 'png').toUpperCase();
                exportBtnLabel.textContent = `Export ${fmt}s`;
            }
        }

        updateExportAccordionBadges();
    }

    window.onExportOptionChange = function () {
        syncExportModalUI(true);
    };

    window.exportPdf = function () {
        if (state.items.length === 0) return;

        // Flush any unsaved annotations in viewer so blur counts & exports are current
        if (state.viewer.isOpen && typeof window.saveCurrentPageAnnotations === 'function') {
            window.saveCurrentPageAnnotations();
        }

        // Default to 'all' on open so clicking an item to rotate/preview never causes accidental partial exports
        exportScope = 'all';

        // Populate controls from persisted non-sensitive preferences
        const setVal = (id, val) => { const el = document.getElementById(id); if (el) el.value = val; };
        const setChk = (id, val) => { const el = document.getElementById(id); if (el) el.checked = !!val; };

        setVal('export-mode', exportPrefs.mode || 'merge');
        setChk('export-zip-chk', exportPrefs.zipOutput);
        setVal('export-image-format', exportPrefs.imageFormat || 'png');
        setVal('export-image-dpi-preset', exportPrefs.imageDpiPreset || '150');
        setVal('export-image-custom-dpi', exportPrefs.imageCustomDpi || 200);
        setVal('export-image-quality', exportPrefs.imageQuality || 90);
        setVal('export-page-size', exportPrefs.pageSize || 'original');
        setVal('export-compression-preset', exportPrefs.compressionPreset || 'none');
        setVal('opt-trigger-dpi', exportPrefs.triggerDpi || 300);
        setVal('opt-target-dpi', exportPrefs.targetDpi || 150);
        setVal('opt-jpeg-quality', exportPrefs.jpegQuality || 85);
        setChk('export-bookmarks-chk', exportPrefs.bookmarks);
        setChk('export-redact-blur-chk', exportPrefs.redactBlur);
        setChk('export-strip-meta-chk', exportPrefs.stripMetadata);

        // Always clear password input and hide password on modal open (never persisted)
        const pwdInput = document.getElementById('export-password');
        const pwdEye = document.getElementById('export-password-eye');
        if (pwdInput) { pwdInput.value = ''; pwdInput.type = 'password'; }
        if (pwdEye) pwdEye.className = 'fas fa-eye text-xs';

        // Keep accordions collapsed by default on open
        setAccordionOpen('security', false);
        setAccordionOpen('metadata', false);

        syncExportModalUI(false);
        dom.exportModal.classList.remove('hidden');
    };

    window.closeExportModal = function () {
        if (dom.exportModal) dom.exportModal.classList.add('hidden');
    };

    window.closeExportSummaryModal = function () {
        if (dom.exportSummaryModal) dom.exportSummaryModal.classList.add('hidden');
    };

    window.toggleSummaryReportDetails = function () {
        const list = document.getElementById('summary-report-list');
        const chevron = document.getElementById('summary-report-chevron');
        if (!list || !chevron) return;
        const opening = list.classList.contains('hidden');
        list.classList.toggle('hidden', !opening);
        chevron.style.transform = opening ? 'rotate(180deg)' : '';
    };

    window.openExportedPath = async function () {
        if (!isElectron || !lastExportResultInfo || !lastExportResultInfo.outputPath) return;
        const res = await ipcRenderer.invoke('open-path', lastExportResultInfo.outputPath);
        if (res && !res.success) {
            showToast('Could not open exported item');
        }
    };

    window.showExportedInFolder = async function () {
        if (!isElectron || !lastExportResultInfo || !lastExportResultInfo.outputPath) return;
        const res = await ipcRenderer.invoke('show-item-in-folder', {
            targetPath: lastExportResultInfo.outputPath,
            isDirectory: !!lastExportResultInfo.isDirectory
        });
        if (res && !res.success) {
            showToast('Could not open folder');
        }
    };

    function showExportSummaryModal(result, savePath, exportOptions) {
        const report = result.report || {};
        const stats = report.stats || {};
        const fixes = Array.isArray(report.fixes) ? report.fixes : [];
        const warnings = Array.isArray(report.warnings) ? report.warnings : [];
        const errors = Array.isArray(report.errors) ? report.errors : [];
        const failedFiles = Array.isArray(result.failedFiles) ? result.failedFiles : [];

        const hasIssues = failedFiles.length > 0 || errors.length > 0;
        const hasWarnings = warnings.length > 0;

        const isDirectory = !!stats.isDirectory;
        lastExportResultInfo = { outputPath: savePath, isDirectory };

        // Header icon & title
        const iconBg = document.getElementById('summary-icon-bg');
        const icon = document.getElementById('summary-icon');
        const titleEl = document.getElementById('summary-title');
        const pathEl = document.getElementById('summary-path');

        if (hasIssues) {
            iconBg.className = 'w-11 h-11 rounded-full bg-amber-500/15 text-amber-500 flex items-center justify-center flex-shrink-0';
            icon.className = 'fas fa-exclamation-triangle text-lg';
            titleEl.textContent = 'Completed with Issues';
        } else {
            iconBg.className = 'w-11 h-11 rounded-full bg-green-500/15 text-green-500 flex items-center justify-center flex-shrink-0';
            icon.className = 'fas fa-check text-lg';
            titleEl.textContent = 'Export Complete';
        }

        if (pathEl) {
            pathEl.textContent = savePath || '';
            pathEl.title = savePath || '';
        }

        // Output stat text
        const filesCreated = stats.filesCreated || 0;
        const pagesExported = stats.pagesExported || 0;
        const mode = stats.mode || exportOptions.mode || 'merge';
        let outputSummary = '';
        if (mode === 'images') {
            const fmt = (stats.imageFormat || exportOptions.imageFormat || 'png').toUpperCase();
            outputSummary = `${filesCreated} ${fmt}${filesCreated === 1 ? '' : 's'}${stats.zipOutput ? ' (ZIP)' : ''}`;
        } else if (mode === 'merge') {
            outputSummary = `1 PDF · ${pagesExported} ${pagesExported === 1 ? 'page' : 'pages'}`;
        } else {
            outputSummary = `${filesCreated} PDF${filesCreated === 1 ? '' : 's'} · ${pagesExported} ${pagesExported === 1 ? 'page' : 'pages'}${stats.zipOutput ? ' (ZIP)' : ''}`;
        }
        document.getElementById('summary-stat-output').textContent = outputSummary;

        // Size stat
        const totalBytes = stats.totalOutputBytes || 0;
        document.getElementById('summary-stat-size').textContent = formatFileSize(totalBytes);

        // Compression savings card
        const savedCard = document.getElementById('summary-stat-saved-card');
        const savedLabel = document.getElementById('summary-stat-saved-label');
        const savedVal = document.getElementById('summary-stat-saved-val');
        const imgsOpt = stats.imagesOptimized || 0;
        const bytesSaved = stats.bytesSaved || 0;

        if (imgsOpt > 0 || bytesSaved > 0) {
            savedLabel.textContent = `${imgsOpt} ${imgsOpt === 1 ? 'image' : 'images'} compressed`;
            if (bytesSaved > 0) {
                const denom = totalBytes + bytesSaved;
                const pct = denom > 0 ? Math.round((bytesSaved / denom) * 100) : 0;
                savedVal.textContent = pct > 0
                    ? `-${pct}% (${formatFileSize(bytesSaved)} saved)`
                    : `${formatFileSize(bytesSaved)} saved`;
            } else {
                savedVal.textContent = 'Optimized';
            }
            savedCard.classList.remove('hidden');
        } else {
            savedCard.classList.add('hidden');
        }

        // Feature badges
        const badgesEl = document.getElementById('summary-badges');
        badgesEl.innerHTML = '';
        const badges = [];
        if (stats.encrypted) badges.push({ icon: 'fa-lock', text: 'AES-256 Protected' });
        if (stats.bookmarksCreated > 0) badges.push({ icon: 'fa-bookmark', text: `${stats.bookmarksCreated} Bookmarks` });
        if (stats.redactedRegions > 0) badges.push({ icon: 'fa-eraser', text: `${stats.redactedRegions} Redacted` });
        if (stats.metadataStripped) badges.push({ icon: 'fa-user-secret', text: 'Metadata Stripped' });
        if (stats.zipOutput) badges.push({ icon: 'fa-file-archive', text: 'ZIP Archive' });

        if (badges.length > 0) {
            badges.forEach(b => {
                const pill = document.createElement('span');
                pill.className = 'inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-medium bg-[var(--bg-container)] border border-[var(--border)] text-[var(--text-sub)]';
                const ic = document.createElement('i');
                ic.className = `fas ${b.icon} text-[10px] text-orange-500`;
                const txt = document.createElement('span');
                txt.textContent = b.text;
                pill.appendChild(ic);
                pill.appendChild(txt);
                badgesEl.appendChild(pill);
            });
            badgesEl.classList.remove('hidden');
        } else {
            badgesEl.classList.add('hidden');
        }

        // Expandable report list
        const reportWrapper = document.getElementById('summary-report-wrapper');
        const reportToggleLabel = document.getElementById('summary-report-toggle-label');
        const reportList = document.getElementById('summary-report-list');
        const reportChevron = document.getElementById('summary-report-chevron');

        reportList.innerHTML = '';
        const appendRow = (iconClass, text) => {
            const row = document.createElement('div');
            row.className = 'report-item text-xs';
            const iEl = document.createElement('i');
            iEl.className = iconClass;
            const spanEl = document.createElement('span');
            spanEl.textContent = text;
            row.appendChild(iEl);
            row.appendChild(spanEl);
            reportList.appendChild(row);
        };

        failedFiles.forEach(f => appendRow('fas fa-times-circle report-icon-err', `Skipped file: ${f}`));
        errors.forEach(err => appendRow('fas fa-times-circle report-icon-err', err));
        warnings.forEach(w => appendRow('fas fa-exclamation-triangle report-icon-warn', w));
        fixes.forEach(fx => appendRow('fas fa-check-circle report-icon-fix', fx));

        const totalEntries = failedFiles.length + errors.length + warnings.length + fixes.length;
        if (totalEntries > 0) {
            const issueCount = failedFiles.length + errors.length + warnings.length;
            reportToggleLabel.textContent = issueCount > 0
                ? `Export Details (${issueCount} ${issueCount === 1 ? 'issue' : 'issues'}, ${fixes.length} applied)`
                : `Export Details (${fixes.length} applied)`;
            reportWrapper.classList.remove('hidden');

            const autoExpand = hasIssues || hasWarnings;
            reportList.classList.toggle('hidden', !autoExpand);
            reportChevron.style.transform = autoExpand ? 'rotate(180deg)' : '';
        } else {
            reportWrapper.classList.add('hidden');
        }

        // Action buttons
        const openBtn = document.getElementById('summary-open-btn');
        const openLabel = document.getElementById('summary-open-label');
        const folderBtn = document.getElementById('summary-folder-btn');
        if (openLabel) openLabel.textContent = isDirectory ? 'Open Folder' : 'Open File';
        if (folderBtn) folderBtn.classList.toggle('hidden', isDirectory || !isElectron);
        if (openBtn) openBtn.classList.toggle('hidden', !isElectron);

        dom.exportSummaryModal.classList.remove('hidden');
        const doneBtn = document.getElementById('summary-done-btn');
        if (doneBtn) doneBtn.focus();
    }

    window.triggerFinalExport = async function () {
        if (state.items.length === 0) return;

        if (state.viewer.isOpen && typeof window.saveCurrentPageAnnotations === 'function') {
            window.saveCurrentPageAnnotations();
        }

        const scopeData = collectExportScopeData(exportScope);
        if (scopeData.pages.length === 0) {
            showToast('No pages in selected export scope');
            return;
        }

        const btn = document.getElementById('btn-final-export');
        const originalBtnText = btn.innerHTML;

        const mode = document.getElementById('export-mode').value;
        const zipOutput = ['batch', 'split', 'images'].includes(mode) && document.getElementById('export-zip-chk').checked;
        const imageFormat = document.getElementById('export-image-format').value || 'png';
        const imageDpiPreset = document.getElementById('export-image-dpi-preset').value || '150';
        const imageDpi = imageDpiPreset === 'custom'
            ? (parseInt(document.getElementById('export-image-custom-dpi').value, 10) || 200)
            : (parseInt(imageDpiPreset, 10) || 150);
        const imageQuality = parseInt(document.getElementById('export-image-quality').value, 10) || 90;

        const pageSize = document.getElementById('export-page-size').value || 'original';
        const compressionPreset = document.getElementById('export-compression-preset').value || 'none';
        const bookmarksChk = document.getElementById('export-bookmarks-chk');
        const bookmarks = mode === 'merge' && bookmarksChk && !bookmarksChk.disabled && bookmarksChk.checked;
        const password = mode === 'images' ? '' : (document.getElementById('export-password')?.value || '');
        const redactBlur = document.getElementById('export-redact-blur-chk')?.checked ?? true;

        const exportOptions = {
            mode,
            zipOutput,
            imageFormat,
            imageDpi,
            imageQuality,
            pageSize,
            fitMode: exportPrefs.fitMode || 'width',
            compressionPreset,
            optimize: compressionPreset !== 'none',
            triggerDpi: parseInt(document.getElementById('opt-trigger-dpi').value, 10) || 300,
            targetDpi: parseInt(document.getElementById('opt-target-dpi').value, 10) || 150,
            jpegQuality: parseInt(document.getElementById('opt-jpeg-quality').value, 10) || 85,
            bookmarks,
            password,
            redactBlur
        };

        const stripMeta = document.getElementById('export-strip-meta-chk')?.checked ?? false;
        const metadata = stripMeta
            ? { strip: true }
            : {
                strip: false,
                title: (document.getElementById('export-meta-title')?.value || '').trim(),
                author: (document.getElementById('export-meta-author')?.value || '').trim(),
                subject: (document.getElementById('export-meta-subject')?.value || '').trim(),
                keywords: (document.getElementById('export-meta-keywords')?.value || '').trim()
            };

        if (isElectron) {
            btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Processing...';
            btn.disabled = true;
            try {
                let defaultName = 'combined_document.pdf';
                if (mode === 'merge' && scopeData.topLevelGroupCount === 1 && scopeData.pages[0]?.parentName) {
                    const base = scopeData.pages[0].parentName.replace(/\.[^.]+$/, '');
                    defaultName = `${base}_exported.pdf`;
                } else if (zipOutput) {
                    defaultName = mode === 'images' ? 'exported_images.zip' : (mode === 'split' ? 'split_pages.zip' : 'batch_export.zip');
                }

                const isFolderDialog = ['batch', 'split', 'images'].includes(mode) && !zipOutput;
                let savePath = await ipcRenderer.invoke('save-file-dialog', {
                    mode,
                    zipOutput,
                    defaultName
                });

                if (savePath && typeof savePath === 'object' && 'canceled' in savePath) {
                    if (savePath.canceled) return;
                    savePath = isFolderDialog ? savePath.filePaths[0] : savePath.filePath;
                }

                if (!savePath) return; // Canceled dialog

                const exportList = [];
                const annotationOverlays = {};
                scopeData.pages.forEach(({ page: p, parentName, parentId }) => {
                    exportList.push({
                        path: p.path,
                        originalIndex: p.originalIndex,
                        rot: p.rot,
                        type: p.type,
                        parentName,
                        parentId,
                        id: p.id
                    });
                    if (p.annotationData) {
                        annotationOverlays[p.id] = p.annotationData;
                    }
                });

                // Clear password field immediately after capturing it
                const pwdInput = document.getElementById('export-password');
                if (pwdInput) pwdInput.value = '';

                closeExportModal();

                const mainExportBtn = document.getElementById('export-btn');
                mainExportBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i>';
                mainExportBtn.disabled = true;

                const result = await ipcRenderer.invoke('merge-files', {
                    items: exportList,
                    outputPath: savePath,
                    metadata,
                    resizeToFit: pageSize !== 'original',
                    exportOptions,
                    annotationOverlay: annotationOverlays
                });

                if (result.success) {
                    showExportSummaryModal(result, savePath, exportOptions);
                } else {
                    showMessageModal('Error', result.error || 'Export failed.', true);
                }

                mainExportBtn.innerHTML = '<i class="fas fa-download transition-transform duration-300 hover:scale-110"></i>';
                mainExportBtn.disabled = false;

            } catch (e) {
                showMessageModal('Export Error', e.message, true);
                const mainExportBtn = document.getElementById('export-btn');
                mainExportBtn.innerHTML = '<i class="fas fa-download transition-transform duration-300 hover:scale-110"></i>';
                mainExportBtn.disabled = false;
            } finally {
                btn.innerHTML = originalBtnText;
                btn.disabled = false;
            }
        } else {
            closeExportModal();
            showMessageModal('Browser Preview', 'Export is simulated in browser preview.', false);
        }
    };

    // --- UI ACTIONS ---
    window.toggleSettings = function () {
        dom.settingsModal.classList.toggle('hidden');
        dom.helpModal.classList.add('hidden');
        const am = document.getElementById('about-modal'); if (am) am.classList.add('hidden');
    }
    window.toggleHelp = function () {
        dom.helpModal.classList.toggle('hidden');
        dom.settingsModal.classList.add('hidden');
        const am = document.getElementById('about-modal'); if (am) am.classList.add('hidden');
    }
    window.toggleAbout = function () {
        const am = document.getElementById('about-modal');
        if (am) {
            am.classList.toggle('hidden');
            dom.settingsModal.classList.add('hidden');
            dom.helpModal.classList.add('hidden');
        }
    }

    window.checkForUpdates = async function (manual = false) {
        const statusEl = document.getElementById('update-status');
        const updateBtn = document.getElementById('check-updates-btn');

        if (manual && statusEl) {
            statusEl.innerText = 'Checking for updates...';
            statusEl.className = 'text-xs font-semibold text-center h-4 text-[var(--text-sub)] animate-pulse';
            if (updateBtn) updateBtn.disabled = true;
        }

        try {
            const response = await fetch('https://api.github.com/repos/khalidghaith/Combine-Plus/releases/latest', { cache: "no-store" });
            if (!response.ok) throw new Error('Network response was not ok');
            const data = await response.json();

            const latestVersion = data.tag_name || data.name || '';
            const cleanLatest = latestVersion.replace(/^v/, '').trim();
            const cleanCurrent = appVersion.replace(/^v/, '').trim();

            const isNewer = (latest, current) => {
                const lParts = latest.split('.').map(Number);
                const cParts = current.split('.').map(Number);
                for (let i = 0; i < Math.max(lParts.length, cParts.length); i++) {
                    const l = lParts[i] || 0;
                    const c = cParts[i] || 0;
                    if (l > c) return true;
                    if (l < c) return false;
                }
                return false;
            };

            if (cleanLatest && cleanLatest !== cleanCurrent && isNewer(cleanLatest, cleanCurrent)) {
                if (statusEl) {
                    statusEl.innerText = `Update Available (v${cleanLatest})!`;
                    statusEl.className = 'text-xs font-semibold text-center h-4 text-green-500';
                }
                if (!manual) {
                    showMessageModal('Update Available', `A new version (v${cleanLatest}) is available! Visit the About tab to download it.`, 'info');
                }
                if (updateBtn) {
                    updateBtn.innerText = 'Download Update';
                    updateBtn.onclick = () => {
                        if (isElectron && ipcRenderer) {
                            require('electron').shell.openExternal(data.html_url);
                        } else {
                            window.open(data.html_url, '_blank');
                        }
                    };
                }
            } else {
                if (manual && statusEl) {
                    statusEl.innerText = 'You are on the latest version.';
                    statusEl.className = 'text-xs font-semibold text-center h-4 text-[var(--text-sub)]';
                }
            }
        } catch (e) {
            console.error("Update check failed:", e);
            if (manual && statusEl) {
                statusEl.innerText = 'Failed to check for updates.';
                statusEl.className = 'text-xs font-semibold text-center h-4 text-red-500';
            }
        } finally {
            if (manual && updateBtn && updateBtn.innerText === 'Check for Updates') {
                updateBtn.disabled = false;
            }
        }
    }

    window.toggleTheme = function () {
        const isLight = document.body.classList.contains('theme-light');
        state.theme = isLight ? 'dark' : 'light';
        document.body.className = `theme-${state.theme}`;
        document.getElementById('app-window').className = `theme-${state.theme} relative`;
        document.getElementById('theme-icon').className = isLight ? 'fas fa-sun text-xs' : 'fas fa-moon text-xs';
        if (isElectron && ipcRenderer) {
            ipcRenderer.send('set-native-theme', state.theme);
        }
        persistSettings();
    }

    window.switchView = function (mode) {
        state.view = mode;
        state.expandedContainerId = null;
        persistSettings();
        render();
    }

    window.toggleContainerExpansion = function (id, e) {
        if (e) e.stopPropagation();
        state.expandedContainerId = (state.expandedContainerId === id) ? null : id;
        render();
    }
    window.toggleExpandList = function (idx) {
        state.items[idx].expanded = !state.items[idx].expanded;
        render();
    }

    window.expandAllToggles = function () {
        if (state.items) {
            state.items.forEach(item => {
                if (item.isMultiPage) item.expanded = true;
            });
            render();
        }
        document.getElementById('list-context-menu')?.classList.add('hidden');
    }

    window.collapseAllToggles = function () {
        if (state.items) {
            state.items.forEach(item => {
                if (item.isMultiPage) item.expanded = false;
            });
            render();
        }
        document.getElementById('list-context-menu')?.classList.add('hidden');
    }

    window.rotatePage = function (pageId, e) {
        if (e) e.stopPropagation();
        saveState();
        let targets = Array.from(state.selected);
        if (!targets.includes(pageId)) targets.push(pageId);
        let changed = false;
        for (let item of state.items) {
            for (let p of item.pages) {
                if (targets.includes(p.id) || targets.includes(item.id)) {
                    p.rot = (p.rot + 90) % 360;
                    p.thumbSrc = null;
                    changed = true;
                }
            }
        }
        if (changed) render();
    }

    window.duplicateItem = function (id, e) {
        if (e) e.stopPropagation();
        saveState();
        let targets = Array.from(state.selected);
        if (!targets.includes(id)) targets.push(id);
        let changed = false;

        for (let targetId of targets) {
            const itemIdx = state.items.findIndex(item => item.id === targetId);
            if (itemIdx !== -1) {
                const originalItem = state.items[itemIdx];
                const newItemId = 'copy_f_' + Date.now() + Math.random().toString(36).substr(2, 5);
                const newPages = originalItem.pages.map(p => ({
                    ...p, id: 'copy_p_' + Date.now() + Math.random().toString(36).substr(2, 5) + '_' + Math.random().toString(36).substr(2, 3),
                    originalFileId: newItemId
                }));
                newPages.forEach((p, idx) => {
                    if (originalItem.pages[idx].annotationData) p.annotationData = JSON.parse(JSON.stringify(originalItem.pages[idx].annotationData));
                });
                const newItem = { ...originalItem, id: newItemId, pages: newPages };
                state.items.splice(itemIdx + 1, 0, newItem);
                changed = true;
                continue;
            }

            for (let i = 0; i < state.items.length; i++) {
                const item = state.items[i];
                const pageIdx = item.pages.findIndex(p => p.id === targetId);
                if (pageIdx !== -1) {
                    if (!item.isMultiPage) {
                        const originalItem = item;
                        const newItemId = 'copy_f_' + Date.now() + Math.random().toString(36).substr(2, 5);
                        const newPages = originalItem.pages.map(p => ({
                            ...p, id: 'copy_p_' + Date.now() + Math.random().toString(36).substr(2, 5) + '_' + Math.random().toString(36).substr(2, 3),
                            originalFileId: newItemId
                        }));
                        newPages.forEach((p, index) => {
                            if (originalItem.pages[index].annotationData) p.annotationData = JSON.parse(JSON.stringify(originalItem.pages[index].annotationData));
                        });
                        const newItem = { ...originalItem, id: newItemId, pages: newPages };
                        state.items.splice(i + 1, 0, newItem);
                        changed = true;
                    } else {
                        const originalPage = item.pages[pageIdx];
                        const newPage = { ...originalPage, id: 'copy_p_' + Date.now() + Math.random().toString(36).substr(2, 5) };
                        if (originalPage.annotationData) newPage.annotationData = JSON.parse(JSON.stringify(originalPage.annotationData));
                        item.pages.splice(pageIdx + 1, 0, newPage);
                        changed = true;
                    }
                    break;
                }
            }
        }
        if (changed) render();
        else { state.history.pop(); updateToolbarState(); }
    }

    window.duplicateSelected = function () {
        if (state.selected.size > 0) duplicateItem(state.lastSelectedId);
    }

    window.revertPage = function (pageId, e) {
        if (e) e.stopPropagation();
        saveState();
        let targets = Array.from(state.selected);
        if (!targets.includes(pageId)) targets.push(pageId);
        let changed = false;

        for (let targetId of targets) {
            let pageData = null;

            outer: for (let i = state.items.length - 1; i >= 0; i--) {
                if (state.items[i].pages.length === 1 && state.items[i].pages[0].id === targetId && !state.items[i].isMultiPage) {
                    pageData = state.items[i].pages[0];
                    state.items.splice(i, 1);
                    break outer;
                }
                for (let j = state.items[i].pages.length - 1; j >= 0; j--) {
                    if (state.items[i].pages[j].id === targetId) {
                        pageData = state.items[i].pages[j];
                        state.items[i].pages.splice(j, 1);
                        break outer;
                    }
                }
            }
            if (!pageData) continue;

            const original = state.items.find(it => it.id === pageData.originalFileId);

            if (original) {
                let insertIndex = original.pages.findIndex(p => p.originalIndex > pageData.originalIndex);
                if (insertIndex === -1) insertIndex = original.pages.length;
                pageData.rot = 0; pageData.thumbSrc = null;
                original.pages.splice(insertIndex, 0, pageData);
                original.expanded = true; original.isMultiPage = true;
                changed = true;
            } else {
                const newLooseItem = {
                    id: 'restored_' + Date.now() + Math.random().toString(36).substr(2, 5),
                    type: pageData.type, name: pageData.name,
                    expanded: true, isMultiPage: false,
                    color: pageData.originalColor, thumbBg: pageData.originalThumbBg,
                    pages: [pageData]
                };
                pageData.rot = 0; pageData.thumbSrc = null;
                state.items.push(newLooseItem);
                changed = true;
            }
        }

        // Cleanup empty multi-page containers
        for (let i = state.items.length - 1; i >= 0; i--) {
            if (state.items[i].isMultiPage && state.items[i].pages.length === 0) {
                state.items.splice(i, 1);
            }
        }

        if (changed) render();
        else { state.history.pop(); updateToolbarState(); }
    }

    function pruneCache() {
        const activePaths = new Set();
        state.items.forEach(item => {
            if (item.path) activePaths.add(item.path);
            if (item.pages) {
                item.pages.forEach(p => {
                    if (p.path) activePaths.add(p.path);
                });
            }
        });

        Object.keys(pdfDocCache).forEach(path => {
            if (!activePaths.has(path)) {
                if (pdfDocCache[path] && typeof pdfDocCache[path].destroy === 'function') {
                    pdfDocCache[path].destroy();
                }
                delete pdfDocCache[path];
            }
        });
    }

    window.deleteSelected = function () {
        if (state.selected.size === 0) return;
        saveState();
        const selectedIds = Array.from(state.selected);
        const toDelete = [];
        state.items.forEach((item, i) => {
            if (selectedIds.includes(item.id)) { toDelete.push({ type: 'file', idx: i }); return; }
            const pagesToDelete = [];
            item.pages.forEach((p, pIdx) => {
                if (selectedIds.includes(p.id)) pagesToDelete.push(pIdx);
            });
            if (pagesToDelete.length > 0) {
                if (pagesToDelete.length === item.pages.length) toDelete.push({ type: 'file', idx: i });
                else toDelete.push({ type: 'page', idx: i, pages: pagesToDelete });
            }
        });
        toDelete.sort((a, b) => b.idx - a.idx);
        toDelete.forEach(task => {
            if (task.type === 'file') state.items.splice(task.idx, 1);
            else task.pages.sort((a, b) => b - a).forEach(pIdx => state.items[task.idx].pages.splice(pIdx, 1));
        });
        state.selected.clear();
        state.lastSelectedId = null;
        pruneCache();
        render();
    }

    function hideContextMenus() {
        dom.itemContextMenu.classList.add('hidden');
        dom.bgContextMenu.classList.add('hidden');
        const listCtx = document.getElementById('list-context-menu');
        if (listCtx) listCtx.classList.add('hidden');
    }

    // --- VIEWER LOGIC ---
    let viewerPdfDoc = null;
    let viewerPage = null;
    let viewerRenderTask = null;
    let viewerNeedsGridRefresh = false;
    let viewerBaseDims = { w: 0, h: 0 };

    window.openViewer = async function (pageId) {
        const pageObj = findPageObject(pageId);
        if (!pageObj) return;

        state.viewer.isOpen = true;
        state.viewer.pageId = pageId;
        state.viewer.scale = 1.0;
        state.viewer.rotation = pageObj.rot || 0;
        state.viewer.tool = 'pan';
        updateViewerCursor();

        // Find parent item to get context
        const parentItem = state.items.find(i => i.pages && i.pages.some(p => p.id === pageId));
        if (parentItem) state.viewer.itemId = parentItem.id;

        dom.viewerModal.classList.remove('hidden');
        // Small delay to allow display:block to apply before opacity transition
        requestAnimationFrame(() => dom.viewerModal.classList.remove('opacity-0'));

        // Reset content
        dom.viewerContent.innerHTML = '';
        dom.viewerContent.style.width = '100%';
        dom.viewerContent.style.height = '100%';
        dom.viewerViewport.scrollTop = 0;
        dom.viewerViewport.scrollLeft = 0;

        await loadAndRenderViewer();
        if (window.viewerFitPage) {
            window.viewerFitPage();
        }
    }

    window.closeViewer = function () {
        if (typeof window.saveCurrentPageAnnotations === 'function') {
            window.saveCurrentPageAnnotations();
        }
        if (viewerNeedsGridRefresh) {
            viewerNeedsGridRefresh = false;
            render();
        }
        state.viewer.isOpen = false;
        dom.viewerModal.classList.add('opacity-0');
        // Notify annotation canvas to reset
        window.dispatchEvent(new CustomEvent('viewerClosed'));
        setTimeout(() => {
            dom.viewerModal.classList.add('hidden');
            dom.viewerContent.innerHTML = '';
            if (viewerRenderTask) { viewerRenderTask.cancel(); viewerRenderTask = null; }
            viewerPdfDoc = null;
            viewerPage = null;
            viewerBaseDims = { w: 0, h: 0 };
        }, 200);
    }

    async function exportAnnotatedPageDataUrl() {
        if (!state.viewer.isOpen) return null;

        // Commit any active text edit before compositing
        if (typeof window.commitActiveTextEditor === 'function') {
            window.commitActiveTextEditor(true);
        } else {
            const textEditor = document.getElementById('annot-text-editor');
            if (textEditor) textEditor.blur();
        }

        const outCanvas = document.createElement('canvas');
        const outCtx = outCanvas.getContext('2d');
        let exportScale = 1.0;
        let exportRot = 0;
        let unrotatedSource = null;

        if (viewerPage) {
            exportRot = ((viewerPage.rotate || 0) + (state.viewer.rotation || 0)) % 360;
            const MAX_DIM = 8192;
            const unscaledVP = viewerPage.getViewport({ scale: 1.0, rotation: exportRot });
            const maxSafeScale = Math.min(MAX_DIM / unscaledVP.width, MAX_DIM / unscaledVP.height);
            exportScale = Math.min(2.0, maxSafeScale);
            const vp = viewerPage.getViewport({ scale: exportScale, rotation: exportRot });

            outCanvas.width = Math.round(vp.width);
            outCanvas.height = Math.round(vp.height);
            outCtx.fillStyle = '#FFFFFF';
            outCtx.fillRect(0, 0, outCanvas.width, outCanvas.height);

            await viewerPage.render({ canvasContext: outCtx, viewport: vp }).promise;

            const hasBlur = typeof window.getActiveAnnotations === 'function' &&
                window.getActiveAnnotations().some(a => a.type === 'BLUR');
            if (hasBlur) {
                const baseVP = viewerPage.getViewport({ scale: exportScale, rotation: 0 });
                const baseCanvas = document.createElement('canvas');
                baseCanvas.width = Math.round(baseVP.width);
                baseCanvas.height = Math.round(baseVP.height);
                const baseCtx = baseCanvas.getContext('2d');
                baseCtx.fillStyle = '#FFFFFF';
                baseCtx.fillRect(0, 0, baseCanvas.width, baseCanvas.height);
                await viewerPage.render({ canvasContext: baseCtx, viewport: baseVP }).promise;
                unrotatedSource = baseCanvas;
            }
        } else {
            const img = dom.viewerContent.querySelector('img');
            if (!img || !img.naturalWidth || !img.naturalHeight) return null;

            exportRot = (state.viewer.rotation || 0) % 360;
            const isSwapped = exportRot % 180 !== 0;
            const natW = img.naturalWidth;
            const natH = img.naturalHeight;
            outCanvas.width = isSwapped ? natH : natW;
            outCanvas.height = isSwapped ? natW : natH;

            outCtx.save();
            outCtx.translate(outCanvas.width / 2, outCanvas.height / 2);
            outCtx.rotate((exportRot * Math.PI) / 180);
            outCtx.drawImage(img, -natW / 2, -natH / 2, natW, natH);
            outCtx.restore();

            exportScale = viewerBaseDims.w > 0 ? (natW / viewerBaseDims.w) : 1.0;
            unrotatedSource = img;
        }

        if (typeof window.renderAnnotationsOntoCanvas === 'function') {
            window.renderAnnotationsOntoCanvas(outCtx, outCanvas.width, outCanvas.height, exportScale, exportRot, unrotatedSource);
        }

        return outCanvas.toDataURL('image/png');
    }

    window.copyAnnotatedImage = async function () {
        try {
            const dataUrl = await exportAnnotatedPageDataUrl();
            if (!dataUrl) {
                showToast('Nothing to copy');
                return;
            }
            if (isElectron && electronClipboard && electronNativeImage) {
                const img = electronNativeImage.createFromDataURL(dataUrl);
                electronClipboard.writeImage(img);
                showToast('Copied annotated image to clipboard');
            } else if (navigator.clipboard && window.ClipboardItem) {
                const res = await fetch(dataUrl);
                const blob = await res.blob();
                await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
                showToast('Copied annotated image to clipboard');
            } else {
                showToast('Clipboard image copy not supported in this browser');
            }
        } catch (err) {
            console.error('Copy annotated image error:', err);
            showToast('Failed to copy image');
        }
    };

    window.saveAnnotatedImage = async function () {
        try {
            const dataUrl = await exportAnnotatedPageDataUrl();
            if (!dataUrl) {
                showToast('Nothing to save');
                return;
            }
            const pageObj = findPageObject(state.viewer.pageId);
            const rawName = (pageObj && pageObj.name) ? pageObj.name.replace(/\.[^.]+$/, '') : 'annotated_screenshot';
            const defaultName = `${rawName}_annotated.png`;

            if (isElectron && ipcRenderer && fs) {
                const result = await ipcRenderer.invoke('save-image-dialog', { defaultName });
                if (result.canceled || !result.filePath) return;
                const base64Data = dataUrl.replace(/^data:image\/png;base64,/, '');
                fs.writeFileSync(result.filePath, Buffer.from(base64Data, 'base64'));
                showToast(`Saved ${path.basename(result.filePath)}`);
            } else {
                const a = document.createElement('a');
                a.href = dataUrl;
                a.download = defaultName;
                a.click();
                showToast(`Saved ${defaultName}`);
            }
        } catch (err) {
            console.error('Save annotated image error:', err);
            showToast('Failed to save PNG');
        }
    };

    window.viewerZoomIn = function () {
        let newScale = state.viewer.scale * 1.25;
        if (newScale > 64.0) newScale = 64.0; // Max 6400%
        setViewerScale(newScale);
    }

    window.viewerZoomOut = function () {
        let newScale = state.viewer.scale / 1.25;
        if (newScale < 0.0008) newScale = 0.0008; // Min 0.08%
        setViewerScale(newScale);
    }

    window.viewerFitToWidth = function () {
        if (!state.viewer.isOpen) return;

        const availableWidth = dom.viewerViewport.clientWidth - 48;
        let contentWidth = 0;

        if (viewerPage) {
            const rotation = ((viewerPage.rotate || 0) + (state.viewer.rotation || 0)) % 360;
            const viewport = viewerPage.getViewport({ scale: 1.0, rotation: rotation });
            contentWidth = viewport.width;
        } else {
            const rotation = state.viewer.rotation || 0;
            const isRotated = rotation % 180 !== 0;
            contentWidth = isRotated ? viewerBaseDims.h : viewerBaseDims.w;
        }

        if (contentWidth > 0) setViewerScale(availableWidth / contentWidth);
    }

    window.viewerFitPage = function () {
        if (!state.viewer.isOpen) return;

        const availableWidth = dom.viewerViewport.clientWidth - 48;
        const availableHeight = dom.viewerViewport.clientHeight - 48;

        let contentWidth = 0;
        let contentHeight = 0;

        if (viewerPage) {
            const rotation = ((viewerPage.rotate || 0) + (state.viewer.rotation || 0)) % 360;
            const viewport = viewerPage.getViewport({ scale: 1.0, rotation: rotation });
            contentWidth = viewport.width;
            contentHeight = viewport.height;
        } else {
            const rotation = state.viewer.rotation || 0;
            const isRotated = rotation % 180 !== 0;
            contentWidth = isRotated ? viewerBaseDims.h : viewerBaseDims.w;
            contentHeight = isRotated ? viewerBaseDims.w : viewerBaseDims.h;
        }

        if (contentWidth > 0 && contentHeight > 0) {
            const scaleX = availableWidth / contentWidth;
            const scaleY = availableHeight / contentHeight;
            setViewerScale(Math.min(scaleX, scaleY));
        }
    }

    window.viewerRotatePage = function (delta) {
        if (!state.viewer.isOpen || !state.viewer.pageId) return;
        const pageObj = findPageObject(state.viewer.pageId);
        if (!pageObj) return;

        // Commit any active floating text editor before changing orientation
        if (typeof window.commitActiveTextEditor === 'function') {
            window.commitActiveTextEditor(true);
        }

        const nextRot = (((pageObj.rot || 0) + delta) % 360 + 360) % 360;
        if (nextRot === (pageObj.rot || 0)) return;

        saveState();
        pageObj.rot = nextRot;
        pageObj.thumbSrc = null;
        state.viewer.rotation = nextRot;

        if (window.viewerFitPage) {
            window.viewerFitPage();
        } else {
            setViewerScale(state.viewer.scale);
        }

        if (viewerPage) {
            viewerNeedsGridRefresh = true;
            if (state.viewer.renderDebounce) {
                clearTimeout(state.viewer.renderDebounce);
                state.viewer.renderDebounce = null;
            }
            renderViewerCanvas();
        } else {
            render();
        }
    };

    function syncExistingPdfCanvasTransform(cssViewport, totalRotation) {
        const existingCanvas = dom.viewerContent.querySelector('canvas');
        if (!existingCanvas) return;
        if (existingCanvas.dataset.renderedPageId !== String(state.viewer.pageId || '')) return;
        const renderedRot = parseInt(existingCanvas.dataset.renderedRotation, 10);
        if (Number.isNaN(renderedRot)) return;

        const diffRot = (((totalRotation - renderedRot) % 360) + 360) % 360;
        if (diffRot === 0) {
            existingCanvas.style.width = '100%';
            existingCanvas.style.height = '100%';
            existingCanvas.style.left = '0';
            existingCanvas.style.top = '0';
            existingCanvas.style.transform = '';
        } else {
            const swapped = diffRot % 180 !== 0;
            existingCanvas.style.width = `${swapped ? cssViewport.height : cssViewport.width}px`;
            existingCanvas.style.height = `${swapped ? cssViewport.width : cssViewport.height}px`;
            existingCanvas.style.left = '50%';
            existingCanvas.style.top = '50%';
            existingCanvas.style.transform = `translate(-50%, -50%) rotate(${diffRot}deg)`;
        }
    }

    function setViewerScale(s) {
        state.viewer.scale = s;
        dom.viewerScaleInput.value = Math.round(s * 100) + '%';

        if (viewerPage) {
            // Calculate new dimensions immediately for smooth zooming
            const rotation = ((viewerPage.rotate || 0) + (state.viewer.rotation || 0)) % 360;
            const cssViewport = viewerPage.getViewport({ scale: s, rotation: rotation });
            dom.viewerContentWrapper.style.width = `${cssViewport.width}px`;
            dom.viewerContentWrapper.style.height = `${cssViewport.height}px`;

            // Canvas is 100% w/h so it auto-resizes with container
            dom.viewerContent.style.width = `100%`;
            dom.viewerContent.style.height = `100%`;
            dom.viewerContent.style.position = 'relative';
            dom.viewerContent.style.overflow = 'hidden';
            syncExistingPdfCanvasTransform(cssViewport, rotation);

            // *** IMMEDIATELY notify the annotation canvas to resize & re-render ***
            // This prevents the CSS-stretch artifact where the old canvas buffer is
            // scaled by the browser to fill the new container size during the debounce window.
            window.dispatchEvent(new CustomEvent('viewerRendered', {
                detail: {
                    width: cssViewport.width,
                    height: cssViewport.height,
                    unscaledW: viewerBaseDims.w,
                    unscaledH: viewerBaseDims.h,
                    scale: s,
                    rotation: rotation,
                    pageId: state.viewer.pageId
                }
            }));

            if (state.viewer.renderDebounce) clearTimeout(state.viewer.renderDebounce);
            state.viewer.renderDebounce = setTimeout(() => {
                renderViewerCanvas();
                // renderViewerCanvas fires its own viewerRendered when the PDF render
                // completes - that will do a final correction pass on the annotation canvas.
            }, 150);
        } else {
            const img = dom.viewerContent.querySelector('img');
            if (img) {
                const rotation = state.viewer.rotation || 0;
                const isRotated = rotation % 180 !== 0;
                const imgW = viewerBaseDims.w * s;
                const imgH = viewerBaseDims.h * s;
                const containerW = isRotated ? imgH : imgW;
                const containerH = isRotated ? imgW : imgH;

                dom.viewerContentWrapper.style.width = `${containerW}px`;
                dom.viewerContentWrapper.style.height = `${containerH}px`;
                dom.viewerContent.style.width = `100%`;
                dom.viewerContent.style.height = `100%`;

                renderViewerImage(img);
                window.dispatchEvent(new CustomEvent('viewerRendered', {
                    detail: {
                        width: containerW,
                        height: containerH,
                        unscaledW: viewerBaseDims.w,
                        unscaledH: viewerBaseDims.h,
                        scale: s,
                        rotation: rotation,
                        pageId: state.viewer.pageId
                    }
                }));
            }
        }
    }

    function updateViewerCursor() {
        if (typeof AnnotationState !== 'undefined' && AnnotationState.currentActiveTool !== 'POINTER') {
            dom.viewerViewport.style.cursor = 'crosshair';
            return;
        }

        if (state.viewer.tool === 'pan') {
            dom.viewerViewport.style.cursor = 'grab';
        } else if (state.viewer.tool === 'region') {
            dom.viewerViewport.style.cursor = 'crosshair';
        }
    }

    window.viewerToggleMode = function () {
        // Mode toggle removed as we are unifying the view logic
    }
    // Hide the mode button as it's no longer needed
    if (dom.viewerModeBtn) dom.viewerModeBtn.style.display = 'none';

    // Redesign Viewer Toolbar
    if (dom.viewerScaleInput && dom.viewerScaleInput.parentElement) {
        let toolbar = dom.viewerScaleInput.parentElement;

        // Move toolbar to root of viewer modal to detach it from any existing header structure
        // This fixes the "toolbar above another bar" issue by allowing us to hide the old header
        if (toolbar.parentElement !== dom.viewerModal) {
            const originalParent = toolbar.parentElement;
            dom.viewerModal.appendChild(toolbar);
            if (originalParent) originalParent.style.display = 'none';
        }

        // Apply floating capsule styles
        toolbar.className = "absolute top-6 left-1/2 transform -translate-x-1/2 flex items-center gap-3 px-4 py-2 bg-[var(--bg-secondary)] border border-[var(--border)] shadow-2xl rounded-full z-[300] transition-all text-[var(--text-main)]";
        toolbar.innerHTML = '';

        // Page Counter
        dom.viewerCounter.className = "text-xs font-medium whitespace-nowrap text-[var(--text-sub)]";
        toolbar.appendChild(dom.viewerCounter);

        // Divider
        const div = document.createElement('div');
        div.className = "w-px h-4 bg-[var(--border)] mx-1";
        toolbar.appendChild(div);

        // Tool Toggle (Pan / Region)
        const btnRegion = document.createElement('button');
        btnRegion.id = 'btn-viewer-region';
        btnRegion.className = "w-8 h-8 rounded-full hover:bg-[var(--hover-bg)] flex items-center justify-center transition-colors text-[var(--text-sub)]";
        btnRegion.innerHTML = '<span class="relative flex items-center justify-center w-full h-full"><i class="far fa-square text-sm"></i><i class="fas fa-search absolute text-[10px] translate-x-0.5 translate-y-0.5"></i></span>';
        btnRegion.title = "Zoom to Region";
        btnRegion.onclick = () => {
            state.viewer.tool = state.viewer.tool === 'pan' ? 'region' : 'pan';
            btnRegion.classList.toggle('bg-[var(--ring-color)]', state.viewer.tool === 'region');
            btnRegion.classList.toggle('text-white', state.viewer.tool === 'region');
            updateViewerCursor();
        };
        toolbar.appendChild(btnRegion);

        // Controls
        const btnClass = "w-8 h-8 rounded-full hover:bg-[var(--hover-bg)] flex items-center justify-center transition-colors text-[var(--text-sub)]";

        const btnZoomOut = document.createElement('button');
        btnZoomOut.className = btnClass;
        btnZoomOut.innerHTML = '<i class="fas fa-minus"></i>';
        btnZoomOut.onclick = window.viewerZoomOut;
        toolbar.appendChild(btnZoomOut);

        dom.viewerScaleInput.className = "w-12 text-center bg-transparent text-sm font-mono focus:outline-none border-b border-transparent focus:border-[var(--ring-color)]";
        toolbar.appendChild(dom.viewerScaleInput);

        const btnZoomIn = document.createElement('button');
        btnZoomIn.className = btnClass;
        btnZoomIn.innerHTML = '<i class="fas fa-plus"></i>';
        btnZoomIn.onclick = window.viewerZoomIn;
        toolbar.appendChild(btnZoomIn);

        const btnFitWidth = document.createElement('button');
        btnFitWidth.className = btnClass;
        btnFitWidth.innerHTML = '<i class="fas fa-arrows-alt-h"></i>';
        btnFitWidth.onclick = window.viewerFitToWidth;
        btnFitWidth.title = "Fit Width (W)";
        toolbar.appendChild(btnFitWidth);

        const btnFitPage = document.createElement('button');
        btnFitPage.className = btnClass;
        btnFitPage.innerHTML = '<i class="fas fa-compress"></i>';
        btnFitPage.onclick = window.viewerFitPage;
        btnFitPage.title = "Fit Page (F)";
        toolbar.appendChild(btnFitPage);

        const divRotateLeft = document.createElement('div');
        divRotateLeft.className = "w-px h-4 bg-[var(--border)] mx-1";
        toolbar.appendChild(divRotateLeft);

        const btnRotateLeft = document.createElement('button');
        btnRotateLeft.id = 'btn-viewer-rotate-left';
        btnRotateLeft.className = btnClass;
        btnRotateLeft.innerHTML = '<i class="fas fa-undo-alt text-xs"></i>';
        btnRotateLeft.title = "Rotate Left 90°";
        btnRotateLeft.onclick = () => window.viewerRotatePage(-90);
        toolbar.appendChild(btnRotateLeft);

        const btnRotateRight = document.createElement('button');
        btnRotateRight.id = 'btn-viewer-rotate-right';
        btnRotateRight.className = btnClass;
        btnRotateRight.innerHTML = '<i class="fas fa-redo-alt text-xs"></i>';
        btnRotateRight.title = "Rotate Right 90°";
        btnRotateRight.onclick = () => window.viewerRotatePage(90);
        toolbar.appendChild(btnRotateRight);

        const divRotateRight = document.createElement('div');
        divRotateRight.className = "w-px h-4 bg-[var(--border)] mx-1";
        toolbar.appendChild(divRotateRight);

        const btnCopy = document.createElement('button');
        btnCopy.id = 'btn-viewer-copy';
        btnCopy.className = btnClass;
        btnCopy.innerHTML = '<i class="fas fa-copy text-xs"></i>';
        btnCopy.title = "Copy Annotated Image (Ctrl+C)";
        btnCopy.onclick = () => {
            if (window.copyAnnotatedImage) window.copyAnnotatedImage();
        };
        toolbar.appendChild(btnCopy);

        const btnAnnotate = document.createElement('button');
        btnAnnotate.id = 'btn-viewer-annotate';
        btnAnnotate.className = "w-8 h-8 rounded-full hover:bg-[var(--hover-bg)] flex items-center justify-center transition-colors text-[var(--text-sub)] ml-1";
        btnAnnotate.innerHTML = '<i class="fas fa-paint-brush text-xs"></i>';
        btnAnnotate.title = "Toggle Annotate Mode";
        btnAnnotate.onclick = () => {
            if (window.toggleAnnotationMode) window.toggleAnnotationMode();
        };
        toolbar.appendChild(btnAnnotate);

        const btnClose = document.createElement('button');
        btnClose.className = "w-8 h-8 rounded-full bg-red-500 text-white flex items-center justify-center hover:bg-red-600 transition-colors shadow-sm ml-2";
        btnClose.innerHTML = '<i class="fas fa-times"></i>';
        btnClose.onclick = window.closeViewer;
        toolbar.appendChild(btnClose);
    }

    window.viewerPrevPage = function () { navigateViewer(-1); }
    window.viewerNextPage = function () { navigateViewer(1); }

    async function navigateViewer(dir) {
        // Flatten all pages into a single list for navigation
        const allPages = [];
        state.items.forEach(item => {
            if (item.pages) allPages.push(...item.pages);
        });

        const currentIdx = allPages.findIndex(p => p.id === state.viewer.pageId);
        if (currentIdx === -1) return;

        const newIdx = currentIdx + dir;
        if (newIdx >= 0 && newIdx < allPages.length) {
            if (typeof window.saveCurrentPageAnnotations === 'function') {
                window.saveCurrentPageAnnotations();
            }
            if (viewerNeedsGridRefresh) {
                viewerNeedsGridRefresh = false;
                render();
            }
            // Notify annotation canvas that page is changing (clears per-page annotations)
            window.dispatchEvent(new CustomEvent('viewerPageChanged'));
            state.viewer.pageId = allPages[newIdx].id;
            state.viewer.rotation = allPages[newIdx].rot;
            await loadAndRenderViewer();
            if (window.viewerFitPage) {
                window.viewerFitPage();
            }
        }
    }

    async function loadAndRenderViewer() {
        const pageObj = findPageObject(state.viewer.pageId);
        if (!pageObj) return;

        // dom.viewerFilename.innerText = pageObj.name;

        let globalIdx = 0, totalPages = 0;
        for (const item of state.items) {
            for (const p of item.pages) {
                totalPages++;
                if (p.id === pageObj.id) globalIdx = totalPages;
            }
        }
        dom.viewerCounter.innerText = `Page ${globalIdx} / ${totalPages}`;
        dom.viewerLoading.classList.remove('hidden');

        // Reset tasks
        if (viewerRenderTask) { viewerRenderTask.cancel(); viewerRenderTask = null; }
        viewerPage = null;

        try {
            const isPdf = pageObj.type === 'file' || (pageObj.path && pageObj.path.toLowerCase().endsWith('.pdf'));

            if (isPdf) {
                if (!pdfDocCache[pageObj.path]) {
                    const loadingTask = pdfjsLib.getDocument(pageObj.path);
                    pdfDocCache[pageObj.path] = await loadingTask.promise;
                }
                viewerPdfDoc = pdfDocCache[pageObj.path];
                viewerPage = await viewerPdfDoc.getPage(pageObj.originalIndex + 1);

                // Set base dims
                const viewport = viewerPage.getViewport({ scale: 1.0 });
                viewerBaseDims = { w: viewport.width, h: viewport.height };

                renderViewerCanvas();
            } else {
                // Image
                const img = new Image();
                img.src = pageObj.path;
                img.className = "select-none pointer-events-none block";
                await img.decode();
                viewerBaseDims = { w: img.naturalWidth, h: img.naturalHeight };

                const rotation = state.viewer.rotation || 0;
                const isRotated = rotation % 180 !== 0;
                const imgW = viewerBaseDims.w * state.viewer.scale;
                const imgH = viewerBaseDims.h * state.viewer.scale;
                const containerW = isRotated ? imgH : imgW;
                const containerH = isRotated ? imgW : imgH;

                dom.viewerContentWrapper.style.width = `${containerW}px`;
                dom.viewerContentWrapper.style.height = `${containerH}px`;
                dom.viewerContent.style.width = `100%`;
                dom.viewerContent.style.height = `100%`;

                renderViewerImage(img);
                window.dispatchEvent(new CustomEvent('viewerRendered', {
                    detail: {
                        width: containerW,
                        height: containerH,
                        unscaledW: viewerBaseDims.w,
                        unscaledH: viewerBaseDims.h,
                        scale: state.viewer.scale,
                        rotation: rotation,
                        pageId: state.viewer.pageId
                    }
                }));
            }
        } catch (e) {
            console.error("Viewer Error:", e);
            dom.viewerContent.innerHTML = `<div class="text-red-500 p-4 bg-white rounded">Error: ${e.message}</div>`;
            dom.viewerLoading.classList.add('hidden');
        }
    }

    function renderViewerCanvas() {
        if (!viewerPage) return;

        if (viewerRenderTask) {
            viewerRenderTask.cancel();
            viewerRenderTask = null;
        }

        const rotation = ((viewerPage.rotate || 0) + (state.viewer.rotation || 0)) % 360;

        // Calculate max safe scale to prevent canvas crash (approx 16k limit)
        const MAX_CANVAS_DIM = 16384;
        const unscaledViewport = viewerPage.getViewport({ scale: 1.0, rotation: rotation });
        const maxScale = Math.min(MAX_CANVAS_DIM / unscaledViewport.width, MAX_CANVAS_DIM / unscaledViewport.height);

        // Use the smaller of requested scale or max safe scale for rendering
        const renderScale = Math.min(state.viewer.scale, maxScale);
        const renderViewport = viewerPage.getViewport({ scale: renderScale, rotation: rotation });
        const cssViewport = viewerPage.getViewport({ scale: state.viewer.scale, rotation: rotation });

        dom.viewerContent.style.width = `${cssViewport.width}px`;
        dom.viewerContent.style.height = `${cssViewport.height}px`;
        dom.viewerContent.style.maxWidth = 'none';
        dom.viewerContent.style.maxHeight = 'none';
        dom.viewerContent.style.position = 'relative';
        dom.viewerContent.style.overflow = 'hidden';
        dom.viewerContentWrapper.style.minWidth = '0';
        dom.viewerContentWrapper.style.minHeight = '0';
        dom.viewerContentWrapper.style.flexShrink = '0';
        dom.viewerContentWrapper.style.position = 'relative';
        dom.viewerContentWrapper.style.margin = 'auto';
        syncExistingPdfCanvasTransform(cssViewport, rotation);

        // Double buffering: Create new canvas, render, then swap
        const canvas = document.createElement('canvas');
        canvas.width = renderViewport.width;
        canvas.height = renderViewport.height;
        canvas.style.width = '100%';
        canvas.style.height = '100%';
        canvas.style.maxWidth = 'none';
        canvas.style.maxHeight = 'none';
        canvas.className = "block absolute top-0 left-0";
        canvas.dataset.renderedRotation = String(rotation);
        canvas.dataset.renderedPageId = String(state.viewer.pageId || '');

        const renderContext = {
            canvasContext: canvas.getContext('2d'),
            viewport: renderViewport
        };

        // Capture scale & rotation at render-START time so the completion callback uses
        // the correct values even if the user zooms or rotates again during the async render.
        const capturedScale = state.viewer.scale;
        const capturedRotation = rotation;
        const capturedPageId = state.viewer.pageId;

        const thisRenderTask = viewerPage.render(renderContext);
        viewerRenderTask = thisRenderTask;
        thisRenderTask.promise.then(() => {
            if (!viewerPage || capturedPageId !== state.viewer.pageId) {
                return;
            }
            const currentRotation = ((viewerPage.rotate || 0) + (state.viewer.rotation || 0)) % 360;
            if (capturedRotation !== currentRotation) {
                return;
            }

            dom.viewerLoading.classList.add('hidden');
            if (viewerRenderTask === thisRenderTask) {
                viewerRenderTask = null;
            }

            // Append new canvas and remove old content
            dom.viewerContent.appendChild(canvas);
            Array.from(dom.viewerContent.children).forEach(child => {
                if (child !== canvas) child.remove();
            });

            // Fire viewerRendered with the CAPTURED scale & rotation (not current stale state).
            // This ensures the annotation canvas matches the PDF that was actually rendered.
            // If the user has already zoomed again, the immediate dispatch from
            // setViewerScale has already updated the annotation canvas, so skip stale dispatches.
            if (capturedScale === state.viewer.scale) {
                const finalVP = viewerPage.getViewport({ scale: capturedScale, rotation: capturedRotation });
                window.dispatchEvent(new CustomEvent('viewerRendered', {
                    detail: {
                        width: finalVP.width,
                        height: finalVP.height,
                        unscaledW: viewerBaseDims.w,
                        unscaledH: viewerBaseDims.h,
                        scale: capturedScale,
                        rotation: capturedRotation,
                        pageId: capturedPageId
                    }
                }));
            }

            if (viewerNeedsGridRefresh) {
                viewerNeedsGridRefresh = false;
                render();
            }
            // If scale has changed, the annotation canvas is already up-to-date
            // from the immediate dispatch in setViewerScale — no action needed.
        }).catch(() => { });
    }

    function renderViewerImage(img) {
        if (!dom.viewerContent.contains(img)) {
            dom.viewerContent.innerHTML = '';
            dom.viewerContent.appendChild(img);
        }

        const rotation = state.viewer.rotation || 0;
        const isRotated = rotation % 180 !== 0;

        const imgW = viewerBaseDims.w * state.viewer.scale;
        const imgH = viewerBaseDims.h * state.viewer.scale;

        const containerW = isRotated ? imgH : imgW;
        const containerH = isRotated ? imgW : imgH;

        dom.viewerContent.style.width = `${containerW}px`;
        dom.viewerContent.style.height = `${containerH}px`;
        dom.viewerContent.style.maxWidth = 'none';
        dom.viewerContent.style.maxHeight = 'none';
        dom.viewerContent.style.minWidth = '0';
        dom.viewerContent.style.minHeight = '0';
        dom.viewerContent.style.flexShrink = '0';
        dom.viewerContent.style.position = 'relative';
        dom.viewerContent.style.margin = 'auto';

        img.style.width = `${imgW}px`;
        img.style.height = `${imgH}px`;
        img.style.position = 'absolute';
        img.style.left = '50%';
        img.style.top = '50%';
        img.style.maxWidth = 'none';
        img.style.maxHeight = 'none';
        img.style.transform = `translate(-50%, -50%) rotate(${rotation}deg)`;

        dom.viewerLoading.classList.add('hidden');
    }

    // --- VIEWER INTERACTION (Zoom & Pan) ---

    // Viewer Panning (Drag and Drop style)
    dom.viewerViewport.addEventListener('mousedown', (e) => {
        if (!state.viewer.isOpen) return;

        // Let the annotation canvas handle events if a drawing tool is active (unless Space-panning)
        if (!window.isViewerSpacePanning && typeof AnnotationState !== 'undefined' && AnnotationState.currentActiveTool !== 'POINTER') return;

        e.preventDefault();

        if (state.viewer.tool === 'pan' || window.isViewerSpacePanning) {
            state.viewer.isDragging = true;
            state.viewer.startX = e.clientX;
            state.viewer.startY = e.clientY;
            state.viewer.scrollLeft = dom.viewerViewport.scrollLeft;
            state.viewer.scrollTop = dom.viewerViewport.scrollTop;
            dom.viewerViewport.style.cursor = 'grabbing';
        } else if (state.viewer.tool === 'region') {
            state.viewer.selection = { startX: e.clientX, startY: e.clientY, currentX: e.clientX, currentY: e.clientY };
            selectionBox.style.left = (e.clientX - dom.viewerViewport.getBoundingClientRect().left + dom.viewerViewport.scrollLeft) + 'px';
            selectionBox.style.top = (e.clientY - dom.viewerViewport.getBoundingClientRect().top + dom.viewerViewport.scrollTop) + 'px';
            selectionBox.style.width = '0px';
            selectionBox.style.height = '0px';
            selectionBox.classList.remove('hidden');
        }
    });

    dom.viewerViewport.addEventListener('mouseleave', () => {
        if (!window.isViewerSpacePanning && typeof AnnotationState !== 'undefined' && AnnotationState.currentActiveTool !== 'POINTER') return;
        if (state.viewer.isDragging) {
            state.viewer.isDragging = false;
            updateViewerCursor();
        }
        if (state.viewer.selection) {
            state.viewer.selection = null;
            selectionBox.classList.add('hidden');
        }
    });

    dom.viewerViewport.addEventListener('mouseup', () => {
        if (!window.isViewerSpacePanning && typeof AnnotationState !== 'undefined' && AnnotationState.currentActiveTool !== 'POINTER') return;
        if (state.viewer.isDragging) {
            state.viewer.isDragging = false;
            if (window.isViewerSpacePanning) dom.viewerViewport.style.cursor = 'grab';
            else updateViewerCursor();
        }
        if (state.viewer.selection) {
            // Commit Zoom
            const sel = state.viewer.selection;
            const x1 = Math.min(sel.startX, sel.currentX);
            const x2 = Math.max(sel.startX, sel.currentX);
            const y1 = Math.min(sel.startY, sel.currentY);
            const y2 = Math.max(sel.startY, sel.currentY);
            const w = x2 - x1;
            const h = y2 - y1;

            if (w > 10 && h > 10) {
                const rect = dom.viewerViewport.getBoundingClientRect();
                const scaleX = rect.width / w;
                const scaleY = rect.height / h;
                const factor = Math.min(scaleX, scaleY);
                const newScale = Math.min(64.0, state.viewer.scale * factor);

                // Center of selection relative to content
                const contentRect = dom.viewerContent.getBoundingClientRect();
                const cx = x1 + w / 2;
                const cy = y1 + h / 2;
                const contentX = cx - contentRect.left;
                const contentY = cy - contentRect.top;

                setViewerScale(newScale);
                dom.viewerContent.offsetHeight; // Force reflow

                // New scroll position
                const newScrollLeft = (contentX * factor) - (rect.width / 2);
                const newScrollTop = (contentY * factor) - (rect.height / 2);

                dom.viewerViewport.scrollLeft = newScrollLeft;
                dom.viewerViewport.scrollTop = newScrollTop;
            }

            state.viewer.selection = null;
            selectionBox.classList.add('hidden');
            state.viewer.tool = 'pan';
            updateViewerCursor();
            const btn = document.getElementById('btn-viewer-region');
            if (btn) { btn.classList.remove('bg-[var(--ring-color)]', 'text-white'); }
        }
    });

    dom.viewerViewport.addEventListener('mousemove', (e) => {
        if (!window.isViewerSpacePanning && typeof AnnotationState !== 'undefined' && AnnotationState.currentActiveTool !== 'POINTER') return;
        if (state.viewer.isDragging) {
            e.preventDefault();
            dom.viewerViewport.style.cursor = 'grabbing';
            const walkX = (e.clientX - state.viewer.startX);
            const walkY = (e.clientY - state.viewer.startY);
            dom.viewerViewport.scrollLeft = state.viewer.scrollLeft - walkX;
            dom.viewerViewport.scrollTop = state.viewer.scrollTop - walkY;
        } else if (state.viewer.selection) {
            e.preventDefault();
            state.viewer.selection.currentX = e.clientX;
            state.viewer.selection.currentY = e.clientY;

            const rect = dom.viewerViewport.getBoundingClientRect();
            const scrollLeft = dom.viewerViewport.scrollLeft;
            const scrollTop = dom.viewerViewport.scrollTop;

            const x1 = Math.min(state.viewer.selection.startX, e.clientX);
            const x2 = Math.max(state.viewer.selection.startX, e.clientX);
            const y1 = Math.min(state.viewer.selection.startY, e.clientY);
            const y2 = Math.max(state.viewer.selection.startY, e.clientY);

            selectionBox.style.left = (x1 - rect.left + scrollLeft) + 'px';
            selectionBox.style.top = (y1 - rect.top + scrollTop) + 'px';
            selectionBox.style.width = (x2 - x1) + 'px';
            selectionBox.style.height = (y2 - y1) + 'px';
        }
    });

    // --- MODAL FUNCTIONS ---
    window.resetApp = function () {
        dom.resetModal.classList.remove('hidden');
        const btn = dom.resetModal.querySelector('button');
        if (btn) btn.focus();
    }
    window.closeResetModal = function () { dom.resetModal.classList.add('hidden'); }
    window.confirmResetApp = function () {
        state.items = []; state.selected.clear(); state.lastSelectedId = null; state.history = []; state.future = [];
        state.history.push("[]\n");
        pdfDocCache = {}; // Clear memory cache
        render();
        closeResetModal();
        updateToolbarState();
    }
    function showMessageModal(title, desc, isError) {
        const iconBg = document.getElementById('msg-icon-bg');
        const icon = document.getElementById('msg-icon');
        document.getElementById('msg-title').innerText = title;
        document.getElementById('msg-desc').innerText = desc;

        if (isError === 'info') {
            iconBg.className = "w-12 h-12 rounded-full bg-blue-100 text-blue-500 flex items-center justify-center flex-shrink-0";
            icon.className = "fas fa-info text-xl";
        } else if (isError) {
            iconBg.className = "w-12 h-12 rounded-full bg-red-100 text-red-500 flex items-center justify-center flex-shrink-0"; icon.className = "fas fa-times text-xl";
        } else {
            iconBg.className = "w-12 h-12 rounded-full bg-green-100 text-green-500 flex items-center justify-center flex-shrink-0"; icon.className = "fas fa-check text-xl";
        }
        dom.messageModal.classList.remove('hidden');
        const btn = dom.messageModal.querySelector('button');
        if (btn) btn.focus();
    }
    window.closeMessageModal = function () { dom.messageModal.classList.add('hidden'); }

    // --- RENDERERS & LOGIC ---
    function sanitizeItems() {
        if (!state.items) state.items = [];
        state.items = state.items.filter(item => !!item);
        state.items.forEach(item => { if (item.pages) item.pages = item.pages.filter(p => !!p); });

        // CLEANUP LOGIC:
        // 1. Remove "loose" single-page wrappers if empty (created during drag or delete)
        // 2. KEEP "file" containers (isMultiPage=true) even if empty, for "Revert" functionality.
        state.items = state.items.filter(item => {
            if (!item.id) return false;
            if (item.pages && item.pages.length > 0) return true; // Has pages -> Keep
            // Is empty.
            // If it's a PDF container (isMultiPage=true), Keep it.
            if (item.isMultiPage) return true;
            // Otherwise (single image wrapper or loose container), Delete it.
            return false;
        });
    }

    function render() {
        sanitizeItems(); // Auto-cleanup before render

        // View Toggling
        if (state.items.length === 0) {
            dom.startView.classList.remove('hidden');
            dom.gridView.classList.add('hidden');
            dom.listView.classList.add('hidden');
        } else {
            dom.startView.classList.add('hidden');
            dom.gridView.classList.toggle('hidden', state.view !== 'grid');
            dom.listView.classList.toggle('hidden', state.view !== 'list');
        }

        // Button States
        const baseClass = "w-7 h-7 rounded text-xs transition-all flex items-center justify-center";
        const activeClass = "bg-white dark:bg-gray-600 shadow-sm text-[var(--accent)]";
        const inactiveClass = "text-[var(--text-sub)] hover:text-[var(--text-main)] bg-transparent";
        document.getElementById('btn-grid').className = `${baseClass} ${state.view === 'grid' ? activeClass : inactiveClass}`;
        document.getElementById('btn-list').className = `${baseClass} ${state.view === 'list' ? activeClass : inactiveClass}`;

        if (state.view === 'grid') renderGrid(); else renderList();
        updateSelectionVisuals();
        renderPdfThumbnails();
    }

    async function renderPdfThumbnails() {
        const canvasesToProcess = Array.from(document.querySelectorAll('canvas.pdf-thumb-pending'));
        if (canvasesToProcess.length === 0) return;

        // FIX: Use a stable worker queue model to prevent resource overload.
        const CONCURRENT_LIMIT = 2; // A safer limit to avoid crashing the browser renderer.

        const worker = async () => {
            while (canvasesToProcess.length > 0) {
                const canvas = canvasesToProcess.shift();
                if (!canvas) continue;

                canvas.classList.remove('pdf-thumb-pending');
                const url = canvas.dataset.url;
                const pageIdx = parseInt(canvas.dataset.pageIndex);
                const pageId = canvas.dataset.id;

                try {
                    let pdfDoc = pdfDocCache[url];
                    if (!pdfDoc) {
                        const loadingTask = pdfjsLib.getDocument(url);
                        pdfDoc = await loadingTask.promise;
                        pdfDocCache[url] = pdfDoc;
                    }
                    const page = await pdfDoc.getPage(pageIdx + 1);
                    const viewport = page.getViewport({ scale: 1 });
                    const MAX_DIMENSION = 1500;
                    const scale = Math.min(MAX_DIMENSION / viewport.width, MAX_DIMENSION / viewport.height, 3);
                    const pageObjRot = findPageObject(pageId)?.rot || 0;
                    const totalRot = (page.rotate + pageObjRot) % 360;
                    const rotatedViewport = page.getViewport({ scale: scale, rotation: totalRot });
                    canvas.width = rotatedViewport.width; canvas.height = rotatedViewport.height;
                    const context = canvas.getContext('2d');
                    context.fillStyle = '#FFFFFF'; context.fillRect(0, 0, canvas.width, canvas.height);

                    // FIX: Add a timeout to prevent a single bad page from hanging the entire render queue.
                    const renderPromise = page.render({
                        canvasContext: context,
                        viewport: rotatedViewport,
                        renderInteractiveForms: true // Enable rendering of annotations and forms
                    }).promise;
                    const timeoutPromise = new Promise((_, reject) =>
                        setTimeout(() => reject(new Error('Render timed out after 10 seconds')), 10000)
                    );
                    await Promise.race([renderPromise, timeoutPromise]);

                    const pageObj = findPageObject(pageId);

                    if (pageObj && pageObj.annotationData && pageObj.annotationData.dataUrl) {
                        try {
                            const img = new Image();
                            img.src = pageObj.annotationData.dataUrl;
                            await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; });

                            const diffRot = pageObj.annotationData._unrotated
                                ? totalRot
                                : (((pageObj.rot || 0) - (pageObj.annotationData.rotation || 0)) % 360);
                            const normalizedDiff = diffRot < 0 ? diffRot + 360 : diffRot;

                            context.save();
                            context.translate(canvas.width / 2, canvas.height / 2);
                            context.rotate((normalizedDiff * Math.PI) / 180);

                            let drawW = canvas.width;
                            let drawH = canvas.height;
                            if (normalizedDiff === 90 || normalizedDiff === 270) {
                                drawW = canvas.height;
                                drawH = canvas.width;
                            }

                            context.drawImage(img, -drawW / 2, -drawH / 2, drawW, drawH);
                            context.restore();
                        } catch (err) {
                            console.error("Failed to apply annotation overlay to thumbnail", err);
                        }
                    }

                    if (pageObj) pageObj.thumbSrc = canvas.toDataURL();
                } catch (error) {
                    const thumbContainer = canvas.parentElement;
                    if (thumbContainer) thumbContainer.innerHTML = `<i class="fas fa-file-pdf text-4xl opacity-40 text-gray-500"></i>`;
                    console.error(`PDF thumbnail generation failed for page ${pageId}:`, error);
                }
            }
        }

        const workers = Array.from({ length: CONCURRENT_LIMIT }, () => worker());
        await Promise.all(workers);
    }

    window.getPageRotation = function (pageId) {
        const page = findPageObject(pageId);
        return page ? (page.rot || 0) : 0;
    };

    window.updatePageAnnotation = function (pageId, annotationData) {
        const page = findPageObject(pageId);
        if (page) {
            const hasChanged = JSON.stringify(page.annotationData) !== JSON.stringify(annotationData);
            if (hasChanged) {
                saveState();
                page.annotationData = annotationData;
                page.thumbSrc = null;
                render();
            }
        }
    };

    window.getPageAnnotation = function (pageId) {
        const page = findPageObject(pageId);
        return page ? page.annotationData : null;
    };

    function findPageObject(id) {
        for (const item of state.items) {
            if (item.id === id) return item;
            for (const page of item.pages) if (page.id === id) return page;
        }
        return null;
    }

    // --- FIXED SELECTION LOGIC ---
    function getVisibleItems() {
        const visible = [];
        state.items.forEach(item => {
            // If it's a single page/image wrapper (not a folder), the rendered selectable is the PAGE itself
            if (!item.isMultiPage && item.pages.length > 0) {
                visible.push(item.pages[0].id);
            } else {
                // It's a container/folder
                visible.push(item.id);
                if (item.expanded && item.pages.length > 0) {
                    item.pages.forEach(p => visible.push(p.id));
                }
            }
        });
        return visible;
    }

    function handleItemClick(e, id) {
        // Standardize ID if clicking container vs page
        if (e.shiftKey && state.lastSelectedId) {
            const visible = getVisibleItems();
            const startIdx = visible.indexOf(state.lastSelectedId);
            const endIdx = visible.indexOf(id);

            if (startIdx !== -1 && endIdx !== -1) {
                const min = Math.min(startIdx, endIdx);
                const max = Math.max(startIdx, endIdx);
                if (!e.ctrlKey) state.selected.clear();
                for (let i = min; i <= max; i++) {
                    state.selected.add(visible[i]);
                }
            }
        } else if (e.ctrlKey || e.metaKey) {
            if (state.selected.has(id)) {
                state.selected.delete(id);
                state.lastSelectedId = null;
            } else {
                state.selected.add(id);
                state.lastSelectedId = id;
            }
        } else {
            state.selected.clear();
            state.selected.add(id);
            state.lastSelectedId = id;
        }

        // Auto-collapse logic: if clicking something outside the expanded container
        if (state.expandedContainerId && !state.keepExpanded) {
            let isInside = (id === state.expandedContainerId);
            if (!isInside) {
                const expandedItem = state.items.find(i => i.id === state.expandedContainerId);
                if (expandedItem && expandedItem.pages && expandedItem.pages.some(p => p.id === id)) {
                    isInside = true;
                }
            }
            if (!isInside) {
                state.expandedContainerId = null;
                render();
                // Return early since render() will rebuild the grid/list and visuals
                return;
            }
        }

        updateSelectionVisuals();
    }

    function renderGrid() {
        dom.gridView.innerHTML = '';
        dom.gridView.className = `grid grid-cols-${state.gridCols} gap-6 pb-24 transition-opacity duration-200`;
        const isAnyExpanded = state.expandedContainerId !== null;

        state.items.forEach((item, parentIdx) => {
            const isExpanded = item.id === state.expandedContainerId;
            const isCompressed = isAnyExpanded && !isExpanded;

            const el = document.createElement('div');

            if (item.isMultiPage) {
                const spanVal = Math.min(state.gridCols, 3);
                let size = isExpanded ? `col-span-${spanVal} row-span-2` : "col-span-1";
                let visuals = isExpanded ? "ring-2 ring-[var(--ring-color)] shadow-xl scale-[1.01] z-10" : "hover:border-gray-300";
                if (isCompressed) visuals = "compressed-state border-transparent";
                let heightClass = isExpanded ? "h-auto" : "aspect-[3/4] w-full flex flex-col";

                el.className = `selectable-item flex flex-col bg-[var(--bg-container)] border border-[var(--border)] rounded-xl overflow-hidden shadow-md ${size} ${visuals} relative grid-item-transition ${heightClass}`;
                el.dataset.id = item.id;
                el.dataset.type = 'container';
                el.dataset.idx = parentIdx;
                el.draggable = !isExpanded;

                el.onclick = (e) => { e.stopPropagation(); handleItemClick(e, item.id); };
                el.ondblclick = (e) => toggleContainerExpansion(item.id, e);

                const icon = item.type === 'img' ? 'fa-image' : 'fa-file-pdf';

                const zoomControls = isExpanded ? `
                        <div class="flex items-center gap-0.5 bg-[var(--bg-container)] border border-[var(--border)] rounded-md p-0.5 mr-1" onclick="event.stopPropagation()" ondblclick="event.stopPropagation()">
                            <button id="btn-expanded-zoom-out" onclick="zoomExpandedPages(-30, event)" ${state.expandedCardSize <= EXPANDED_CARD_MIN ? 'disabled' : ''} title="Shrink Pages (Ctrl+Scroll)" class="w-6 h-6 rounded hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-30 flex items-center justify-center text-[var(--text-sub)] transition-colors">
                                <i class="fas fa-search-minus text-[11px]"></i>
                            </button>
                            <button id="btn-expanded-zoom-in" onclick="zoomExpandedPages(30, event)" ${state.expandedCardSize >= EXPANDED_CARD_MAX ? 'disabled' : ''} title="Enlarge Pages (Ctrl+Scroll)" class="w-6 h-6 rounded hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-30 flex items-center justify-center text-[var(--text-sub)] transition-colors">
                                <i class="fas fa-search-plus text-[11px]"></i>
                            </button>
                        </div>
                ` : '';

                el.innerHTML = `
                    <div class="flex items-center px-4 py-3 bg-[var(--bg-secondary)] border-b border-[var(--border)] gap-3 select-none">
                        <div class="w-8 h-8 rounded flex items-center justify-center ${item.thumbBg} text-[var(--text-sub)] item-icon">
                            <i class="fas ${icon}"></i>
                        </div>
                        <div class="flex-1 min-w-0">
                            <div class="text-sm font-semibold truncate item-name">${item.name}</div>
                            <div class="text-xs text-[var(--text-sub)] item-info">${item.pages.length} pages</div>
                        </div>
                        ${zoomControls}
                        <button onclick="duplicateItem('${item.id}', event)" title="Duplicate PDF" class="w-8 h-8 rounded hover:bg-black/5 flex items-center justify-center text-[var(--text-sub)] transition-transform">
                            <i class="fas fa-clone"></i>
                        </button>
                        <button onclick="toggleContainerExpansion('${item.id}', event)" title="${isExpanded ? 'Collapse' : 'Expand'}" class="w-8 h-8 rounded hover:bg-black/5 flex items-center justify-center text-[var(--text-sub)] transition-transform">
                            <i class="fas ${isExpanded ? 'fa-compress-alt' : 'fa-expand-alt'}"></i>
                        </button>
                        <div class="w-1.5 h-8 rounded-full ${item.color}"></div>
                    </div>
                `;

                const body = document.createElement('div');
                // Use min-height and flex-grow to better fill the expanded space
                const cardSize = isExpanded ? (state.expandedCardSize || 150) : 100;
                const gapClass = (isExpanded && cardSize >= 180) ? 'gap-3' : 'gap-2';
                const height = isExpanded ? "min-h-[500px] flex-1" : "flex-1";
                body.className = `p-3 grid ${gapClass} ${height} overflow-y-auto content-start transition-all grid-container-body flex-grow`;
                body.dataset.expanded = isExpanded ? 'true' : 'false';
                // Dynamic grid columns: user-zoomable when expanded, compact preview when collapsed
                body.style.gridTemplateColumns = `repeat(auto-fill, minmax(min(${cardSize}px, 100%), 1fr))`;

                item.pages.forEach((page, pIdx) => {
                    body.appendChild(createPageCard(page, item, parentIdx, pIdx, false, false, isExpanded));
                });
                el.appendChild(body);
                el.addEventListener('dragstart', handleDragStart);
                el.addEventListener('dragend', handleDragEnd);

            } else {
                if (item.pages.length > 0) {
                    dom.gridView.appendChild(createPageCard(item.pages[0], item, parentIdx, 0, true, isCompressed));
                }
                return;
            }
            dom.gridView.appendChild(el);
        });
        updateGridDensity();
    }

    function createPageCard(page, parent, parentIdx, pageIdx, isTopLevel, isCompressed = false, isInExpanded = false) {
        const el = document.createElement('div');
        const base = "selectable-item relative group flex flex-col gap-2 cursor-grab active:cursor-grabbing select-none bg-[var(--bg-secondary)] border border-[var(--border)] rounded-lg hover:shadow-md transition-all";
        // FIX: Apply aspect ratio to the top-level and expanded inner cards so they scale proportionally on zoom.
        // The inner thumbnail will be flex-1 to fill the remaining space.
        const size = isTopLevel ? "p-3 col-span-1 aspect-[3/4]" : (isInExpanded ? "p-2.5 aspect-[3/4]" : "p-2");
        const stateClass = isCompressed ? "compressed-state" : "";
        el.className = `${base} ${size} ${stateClass}`;
        el.draggable = true;
        el.dataset.type = isTopLevel ? 'card-toplevel' : 'card-inner';
        el.dataset.parentIdx = parentIdx;
        el.dataset.pageIdx = pageIdx;
        el.dataset.id = page.id;

        let revertBtn = '';
        if (page.type !== 'img' && page.originalFileId && page.originalFileId !== parent.id) {
            revertBtn = `<button onclick="revertPage('${page.id}', event)" title="Revert to Original File" class="w-6 h-6 rounded-full hover:bg-[var(--hover-bg)] text-[var(--text-sub)] flex items-center justify-center"><i class="fas fa-reply text-xs"></i></button>`;
        }
        const colorDot = page.type === 'img' ? '' : `<div class="w-2 h-2 rounded-full ${page.originalColor || parent.color}"></div>`;

        let thumbContent;
        const isPDF = page.type === 'file' && page.path.toLowerCase().endsWith('.pdf');
        if (page.thumbSrc) {
            thumbContent = `<div class="w-full h-full flex items-center justify-center bg-gray-100"><img src="${page.thumbSrc}" alt="Page Thumbnail" class="w-full h-full object-contain" style="transform: none"></div>`;
        } else if (page.type === 'img') {
            const diffRot = page.annotationData ? ((page.rot || 0) - (page.annotationData.rotation || 0)) % 360 : 0;
            const annotOverlay = (page.annotationData && page.annotationData.dataUrl)
                ? `<img src="${page.annotationData.dataUrl}" class="absolute inset-0 w-full h-full object-contain pointer-events-none" style="transform: rotate(${diffRot}deg)">`
                : '';
            thumbContent = `<div class="w-full h-full flex items-center justify-center bg-gray-100 relative overflow-hidden">
                <img src="${page.path}" alt="Image File" class="w-full h-full object-contain" style="transform: rotate(${page.rot}deg)">
                ${annotOverlay}
            </div>`;
        } else if (isPDF) {
            thumbContent = `<div class="w-full h-full flex items-center justify-center bg-white"><canvas class="pdf-thumb-pending w-full h-full object-contain" data-url="${page.path}" data-page-index="${page.originalIndex}" data-id="${page.id}"></canvas></div>`;
        } else {
            const icon = page.type === 'img' ? 'fa-image' : 'fa-file-pdf';
            thumbContent = `<div class="transition-transform duration-300"><i class="fas ${icon} ${isTopLevel ? 'text-4xl' : 'text-2xl'} opacity-40 text-gray-500"></i></div>`;
        }

        const hasAnnotations = page.annotationData && page.annotationData.nodes && page.annotationData.nodes.length > 0;
        const annotBadge = hasAnnotations
            ? `<div title="Annotated (${page.annotationData.nodes.length})" class="absolute top-1.5 right-1.5 w-5 h-5 rounded-full bg-[var(--accent)] text-white shadow flex items-center justify-center z-10 pointer-events-none"><i class="fas fa-pen-nib text-[9px]"></i></div>`
            : '';

        el.innerHTML = `
            <!-- The thumbnail container is now flex-1 to fill space left by the footer -->
            <div class="flex-1 w-full ${page.originalThumbBg || 'bg-gray-100'} rounded-md flex items-center justify-center overflow-hidden relative min-h-0">
                ${thumbContent}
                ${annotBadge}
            </div>
            <div class="flex items-center gap-2 mt-auto">
                ${colorDot}
                <span class="text-xs font-semibold text-[var(--text-sub)] truncate flex-1 item-name">${page.name}</span>
            </div>
            <div class="flex items-center justify-end gap-1 pt-2 border-t border-[var(--border)]" ondblclick="event.stopPropagation()">
                ${revertBtn}
                <button onclick="duplicateItem('${page.id}', event)" title="Duplicate" class="w-6 h-6 rounded-full hover:bg-[var(--hover-bg)] text-[var(--text-sub)] flex items-center justify-center"><i class="fas fa-clone text-xs"></i></button>
                <span class="text-[10px] text-[var(--text-sub)] font-mono ml-1">${page.rot}°</span>
                <button onclick="rotatePage('${page.id}', event)" title="Rotate 90°" class="w-6 h-6 rounded-full hover:bg-[var(--hover-bg)] text-[var(--text-sub)] flex items-center justify-center"><i class="fas fa-redo-alt text-xs"></i></button>
            </div>
        `;
        el.onclick = (e) => { e.stopPropagation(); handleItemClick(e, page.id); };
        // Add double click to open viewer
        el.ondblclick = (e) => { e.stopPropagation(); openViewer(page.id); };
        el.addEventListener('dragstart', handleDragStart);
        el.addEventListener('dragend', handleDragEnd);
        return el;
    }

    function renderList() {
        dom.listView.innerHTML = '';
        state.items.forEach((item, idx) => {
            const el = document.createElement('div');
            el.className = "flex flex-col bg-[var(--bg-secondary)] border border-[var(--border)] rounded-lg overflow-hidden list-row shadow-sm";
            const header = document.createElement('div');

            // Unified ID Logic for selection: Single page wrapper -> Page ID. Folder -> Item ID.
            let headerId = (!item.isMultiPage && item.pages.length === 1) ? item.pages[0].id : item.id;

            header.className = "selectable-item flex items-center p-3 gap-3 cursor-grab hover:bg-black/5 dark:hover:bg-white/5 list-parent-header transition-colors";
            header.draggable = true;
            header.dataset.type = item.isMultiPage ? 'list-parent' : 'card-toplevel';
            header.dataset.idx = idx;
            header.dataset.id = headerId;

            if (!item.isMultiPage && item.pages.length === 1) { header.dataset.parentIdx = idx; header.dataset.pageIdx = 0; }

            const chevron = (item.isMultiPage)
                ? `<button onclick="toggleExpandList(${idx})" class="w-6 h-6 text-[var(--text-sub)] transition-transform ${item.expanded ? 'rotate-90' : ''} flex-shrink-0"><i class="fas fa-chevron-right text-xs"></i></button>`
                : `<div class="w-6 flex-shrink-0"></div>`;

            let revertBtn = '', rotateBtn = '', duplicateBtn = '', rotText = '', colorDot = `<div class="w-2 h-8 rounded-l ${item.color} flex-shrink-0"></div>`;

            if (!item.isMultiPage && item.pages.length === 1) {
                const page = item.pages[0];
                if (page && page.type === 'img') colorDot = '<div class="w-2 h-8 flex-shrink-0"></div>';
                else if (page && page.originalFileId && page.originalFileId !== item.id) { revertBtn = `<button onclick="revertPage('${page.id}', event)" title="Revert" class="w-8 h-8 rounded-full hover:bg-black/10 flex items-center justify-center text-[var(--text-sub)]"><i class="fas fa-reply text-xs"></i></button>`; }
                if (page) { rotText = `<span class="text-[10px] text-[var(--text-sub)] font-mono ml-1 w-6 text-center">${page.rot}°</span>`; rotateBtn = `<button onclick="rotatePage('${page.id}', event)" title="Rotate 90°" class="w-8 h-8 rounded-full hover:bg-black/10 flex items-center justify-center text-[var(--text-sub)]"><i class="fas fa-redo-alt text-xs"></i></button>`; duplicateBtn = `<button onclick="duplicateItem('${page.id}', event)" title="Duplicate" class="w-8 h-8 rounded-full hover:bg-black/10 flex items-center justify-center text-[var(--text-sub)]"><i class="fas fa-clone text-xs"></i></button>`; }
            } else if (item.isMultiPage) {
                duplicateBtn = `<button onclick="duplicateItem('${item.id}', event)" title="Duplicate PDF" class="w-8 h-8 rounded-full hover:bg-black/10 flex items-center justify-center text-[var(--text-sub)]"><i class="fas fa-clone text-xs"></i></button>`;
            }

            if (!revertBtn) revertBtn = '<div class="w-8 h-8"></div>';
            if (!rotText) rotText = '<div class="w-6 ml-1"></div>';
            if (!rotateBtn) rotateBtn = '<div class="w-8 h-8"></div>';

            let thumbContent;
            if (!item.isMultiPage && item.pages[0]?.thumbSrc) {
                thumbContent = `<div class="w-8 h-8 rounded flex items-center justify-center bg-gray-100 overflow-hidden border border-[var(--border)] flex-shrink-0"><img src="${item.pages[0].thumbSrc}" alt="Page Thumbnail" class="w-full h-full object-contain" style="transform: none"></div>`;
            }
            else if (!item.isMultiPage && item.pages[0]?.type === 'img') {
                const p = item.pages[0];
                const diffRot = p.annotationData ? ((p.rot || 0) - (p.annotationData.rotation || 0)) % 360 : 0;
                const annotOverlay = (p.annotationData && p.annotationData.dataUrl)
                    ? `<img src="${p.annotationData.dataUrl}" class="absolute inset-0 w-full h-full object-contain pointer-events-none" style="transform: rotate(${diffRot}deg)">`
                    : '';
                thumbContent = `<div class="w-8 h-8 rounded flex items-center justify-center bg-gray-100 overflow-hidden border border-[var(--border)] flex-shrink-0 relative">
                    <img src="${p.path}" alt="Image File" class="w-full h-full object-contain" style="transform: rotate(${p.rot}deg)">
                    ${annotOverlay}
                </div>`;
            }
            else {
                const icon = item.type === 'img' ? 'fa-image' : 'fa-file-pdf';
                thumbContent = `<div class="w-8 h-8 rounded flex items-center justify-center ${item.thumbBg} text-[var(--text-sub)] flex-shrink-0"><i class="fas ${icon}"></i></div>`;
            }

            const actionsContainer = `
                <div class="flex items-center justify-end gap-1 flex-shrink-0" style="min-width: 200px;" ondblclick="event.stopPropagation()">
                    ${revertBtn} ${duplicateBtn} ${rotText} ${rotateBtn}
                    <div class="text-xs text-[var(--text-sub)] w-12 text-right">${item.isMultiPage ? item.pages.length + ' pgs' : ''}</div>
                    ${colorDot}
                </div>
            `;

            const itemHasAnnotations = item.pages && item.pages.some(p => p.annotationData && p.annotationData.nodes && p.annotationData.nodes.length > 0);
            const listAnnotBadge = itemHasAnnotations
                ? `<span title="Annotated" class="inline-flex items-center justify-center w-4 h-4 rounded-full bg-[var(--accent)] text-white shrink-0"><i class="fas fa-pen-nib text-[8px]"></i></span>`
                : '';

            header.innerHTML = `${chevron}${thumbContent}<div class="flex-1 font-medium text-sm text-[var(--text-sub)] min-w-0 truncate item-name">${item.name}</div>${listAnnotBadge}${actionsContainer}`;
            header.onclick = (e) => handleItemClick(e, headerId);
            // Add double click to open viewer (if it's a single page item)
            if (!item.isMultiPage && item.pages.length === 1) {
                header.ondblclick = (e) => { e.stopPropagation(); openViewer(item.pages[0].id); };
            }
            header.addEventListener('dragstart', handleDragStart);
            header.addEventListener('dragend', handleDragEnd);
            el.appendChild(header);

            if (item.isMultiPage && item.expanded) {
                const body = document.createElement('div');
                body.className = "bg-black/5 dark:bg-white/5 pl-12 pr-4 py-2 grid gap-1 border-t border-[var(--border)] list-child-body transition-all";
                item.pages.forEach((page, pIdx) => {
                    const row = document.createElement('div');
                    row.className = "selectable-item flex items-center p-2 rounded hover:bg-white/50 dark:hover:bg-black/20 cursor-grab gap-3 list-child-row transition-colors";
                    row.draggable = true;
                    row.dataset.type = 'list-child'; row.dataset.parentIdx = idx; row.dataset.pageIdx = pIdx;
                    row.dataset.id = page.id;

                    let childRevert = '';
                    if (page.originalFileId && page.originalFileId !== item.id) {
                        childRevert = `<button onclick="revertPage('${page.id}', event)" title="Revert" class="w-6 h-6 rounded-full hover:bg-black/10 flex items-center justify-center text-[var(--text-sub)]"><i class="fas fa-reply text-xs"></i></button>`;
                    }
                    const childAnnotBadge = (page.annotationData && page.annotationData.nodes && page.annotationData.nodes.length > 0)
                        ? `<span title="Annotated" class="inline-flex items-center justify-center w-4 h-4 rounded-full bg-[var(--accent)] text-white shrink-0"><i class="fas fa-pen-nib text-[8px]"></i></span>`
                        : '';
                    const childRotText = `<span class="text-[10px] text-[var(--text-sub)] font-mono ml-1">${page.rot}°</span>`;
                    row.innerHTML = `<div class="w-2 h-2 rounded-full ${page.originalColor || item.color}"></div><span class="text-sm text-[var(--text-sub)] flex-1 truncate item-name">${page.name}</span>${childAnnotBadge}<div class="flex items-center gap-2" ondblclick="event.stopPropagation()">${childRevert}<button onclick="duplicateItem('${page.id}', event)" title="Duplicate" class="w-6 h-6 rounded-full hover:bg-black/10 flex items-center justify-center text-[var(--text-sub)]"><i class="fas fa-clone text-xs"></i></button>${childRotText}<button onclick="rotatePage('${page.id}', event)" title="Rotate 90°" class="w-6 h-6 rounded-full hover:bg-black/10 flex items-center justify-center text-[var(--text-sub)]"><i class="fas fa-redo-alt text-xs"></i></button></div>`;
                    row.onclick = (e) => { e.stopPropagation(); handleItemClick(e, page.id); };
                    // Add double click to open viewer
                    row.ondblclick = (e) => { e.stopPropagation(); openViewer(page.id); };
                    row.addEventListener('dragstart', handleDragStart);
                    row.addEventListener('dragend', handleDragEnd);
                    body.appendChild(row);
                });
                el.appendChild(body);
            }
            dom.listView.appendChild(el);
        });

        // Add the dedicated drop zone at the end of the list
        const dropTail = document.createElement('div');
        dropTail.id = 'list-drop-tail';
        dropTail.className = 'rounded-lg'; // Remove idle styles, rely on CSS
        dom.listView.appendChild(dropTail);
    }

    function handleDragStart(e) {
        e.stopPropagation();
        const id = this.dataset.id;
        // If the dragged item isn't selected, clear selection and select only this item.
        if (!state.selected.has(id)) {
            state.selected.clear();
            state.selected.add(id);
            updateSelectionVisuals();
        }
        activeDrag = { type: 'internal' }; // Set the global drag state.
        dragSource = { type: this.dataset.type, parentIdx: parseInt(this.dataset.parentIdx ?? this.dataset.idx), pageIdx: this.dataset.pageIdx !== undefined ? parseInt(this.dataset.pageIdx) : null, selectedIds: Array.from(state.selected) };

        // FIX: Set a custom data transfer type to reliably identify internal drags.
        e.dataTransfer.setData('application/x-combine-plus-internal', 'true');

        this.classList.add('dragging');
    }

    // FIX: Aggressively clean up visual artifacts in handleDragEnd
    function handleDragEnd(e) {
        activeDrag = null; // Reset the global drag state.
        // FIX: Always reset dragSource on drag end to prevent conflicts with external file drops.
        dragSource = null;
        dropTarget = null;
        this.classList.remove('dragging');
        resetMarkers();
        document.querySelectorAll('.drop-target-bg').forEach(el => el.classList.remove('drop-target-bg'));
        dom.mainScroll.classList.remove('border-dashed', 'border-4', 'border-[var(--ring-color)]', 'border-opacity-50');
    }

    function handleItemReorderDragOver(e) {
        e.preventDefault();

        // This function is now only called for internal drags.
        if (!dragSource) return;

        resetMarkers();
        document.querySelectorAll('.drop-target-bg').forEach(el => el.classList.remove('drop-target-bg'));
        if (state.view === 'grid') {
            gridDragOver(e);
        } else {
            listDragOver(e);
        }
    }

    function gridDragOver(e) {
        const containerEl = e.target.closest('[data-type="container"]');
        const isPageDrag = dragSource.type.includes('card') || dragSource.type === 'list-child' || dragSource.type === 'list-parent';
        const gapSize = 8;

        if (isPageDrag && containerEl) {
            const cIdx = parseInt(containerEl.dataset.idx);
            const containerBody = containerEl.querySelector('.grid-container-body');
            if (!containerBody) return;
            const cards = Array.from(containerBody.children);
            if (cards.length === 0 || e.target === containerBody) {
                containerBody.classList.add('drop-target-bg');
                dropTarget = { action: 'insert-into-container', destIdx: cIdx, innerIdx: cards.length };
                return;
            }
            let closest = { dist: Infinity, el: null, side: 'left', idx: 0 };
            cards.forEach((c, i) => {
                const rect = c.getBoundingClientRect();
                const dist = Math.hypot(e.clientX - (rect.left + rect.width / 2), e.clientY - (rect.top + rect.height / 2));
                if (dist < closest.dist) closest = { dist, el: c, idx: i, side: e.clientX > (rect.left + rect.width / 2) ? 'right' : 'left', rect };
            });
            if (closest.el) {
                const targetInnerIdx = closest.side === 'left' ? closest.idx : closest.idx + 1;
                const rect = closest.el.getBoundingClientRect();
                const x = closest.side === 'left' ? rect.left - (gapSize / 2) : rect.right + (gapSize / 2);
                positionMarkerV(x, rect.top, rect.height);
                dropTarget = { action: 'insert-into-container', destIdx: cIdx, innerIdx: targetInnerIdx };
            }
            return;
        }

        const containers = Array.from(dom.gridView.children);
        let closest = { dist: Infinity, el: null, side: 'left' };
        containers.forEach((c, i) => {
            const rect = c.getBoundingClientRect();
            const dist = Math.hypot(e.clientX - (rect.left + rect.width / 2), e.clientY - rect.top);
            if (dist < closest.dist) closest = { dist, el: c, idx: i, side: e.clientX > (rect.left + rect.width / 2) ? 'right' : 'left', rect };
        });
        if (closest.el) {
            let destIdx = closest.side === 'left' ? closest.idx : closest.idx + 1;
            const rect = closest.el.getBoundingClientRect();
            const outerGapSize = 24;
            let x = closest.side === 'left' ? rect.left - (outerGapSize / 2) : rect.right + (outerGapSize / 2);

            // FIX: Allow dropping at the very beginning of the list.
            if (closest.idx === 0 && closest.side === 'left') {
                destIdx = 0;
                x = rect.left - (outerGapSize / 2);
            }

            positionMarkerV(x, rect.top, rect.height);
            dropTarget = { action: 'reorder-top', destIdx };
        }
    }

    function listDragOver(e) {
        const row = e.target.closest('.list-row');
        const childRow = e.target.closest('.list-child-row');
        const outerGapSize = 8;
        const innerGapSize = 4;
        const isPageDrag = dragSource.type.includes('card') || dragSource.type === 'list-child' || dragSource.type === 'list-parent';

        // NEW: Check for the dedicated drop zone at the end of the list first.
        const dropTailEl = e.target.closest('#list-drop-tail');
        if (dropTailEl) {
            const rect = dropTailEl.getBoundingClientRect();
            //positionMarkerH(rect.left, rect.width, rect.top + (outerGapSize / 2));
            dropTarget = { action: 'reorder-list-top', destIdx: state.items.length };
            // Add visual feedback to the drop tail itself
            dropTailEl.classList.add('drop-target-bg');
            return;
        }

        if (childRow) {
            const rect = childRow.getBoundingClientRect();
            const midY = rect.top + rect.height / 2;
            const pIdx = parseInt(childRow.dataset.parentIdx);
            const cIdx = parseInt(childRow.dataset.pageIdx);
            const isAfter = e.clientY > midY;
            const y = isAfter ? rect.bottom + (innerGapSize / 2) : rect.top - (innerGapSize / 2);
            positionMarkerH(rect.left, rect.width, y);
            dropTarget = { action: 'insert-into-container', destIdx: pIdx, innerIdx: isAfter ? cIdx + 1 : cIdx };
            return;
        }
        if (row) {
            const header = row.querySelector('.list-parent-header');
            const rect = header.getBoundingClientRect();
            const midY = rect.top + rect.height / 2;
            const idx = parseInt(header.dataset.idx);
            if (isPageDrag && state.items[idx].isMultiPage && e.clientY > rect.top + 5 && e.clientY < rect.bottom - 5) {
                header.classList.add('drop-target-bg');
                dropTarget = { action: 'insert-into-container', destIdx: idx, innerIdx: state.items[idx].pages.length };
                return;
            }
            if (e.clientY < midY) {
                const y = rect.top - (outerGapSize / 2);
                positionMarkerH(rect.left, rect.width, y);
                dropTarget = { action: 'reorder-list-top', destIdx: idx };
                return;
            } else {
                const y = rect.bottom + (outerGapSize / 2);
                positionMarkerH(rect.left, rect.width, y);
                dropTarget = { action: 'reorder-list-top', destIdx: idx + 1 };
                return;
            }
        }

        // If no row is found, check if we are at the very top of the list view area.
        const listBounds = dom.listView.getBoundingClientRect();
        if (!row && e.clientY < listBounds.top + 20) {
            positionMarkerH(listBounds.left, listBounds.width, listBounds.top + (outerGapSize / 2));
            dropTarget = { action: 'reorder-list-top', destIdx: 0 };
            return;
        }
    }

    function handleItemReorderDrop(e) {
        e.preventDefault(); e.stopPropagation();

        // FIX: Aggressively clean up visual artifacts at start of Drop
        resetMarkers();
        document.querySelectorAll('.drop-target-bg').forEach(el => el.classList.remove('drop-target-bg'));
        dom.mainScroll.classList.remove('border-dashed', 'border-4', 'border-[var(--ring-color)]', 'border-opacity-50');

        if (!dropTarget || !dragSource) return;

        // Wrap in try/catch to ensure UI doesn't freeze if logic errors out
        try {
            saveState();

            const idsToMove = new Set(dragSource.selectedIds);
            const itemsToMove = [];
            const originalTopLevelIndices = [];
            for (let i = state.items.length - 1; i >= 0; i--) {
                const item = state.items[i];

                // Remove selected pages from within a container
                if (item.pages) {
                    for (let j = item.pages.length - 1; j >= 0; j--) {
                        if (idsToMove.has(item.pages[j].id)) {
                            itemsToMove.unshift(item.pages.splice(j, 1)[0]);
                        }
                    }
                }

                // Remove a selected top-level container
                if (idsToMove.has(item.id)) {
                    originalTopLevelIndices.unshift(i);
                    itemsToMove.unshift(state.items.splice(i, 1)[0]);
                }
            }

            // 3. Determine the correct insertion point.
            let destIdx = dropTarget.destIdx;
            if (dropTarget.action.includes('reorder')) {
                // FIX: Correct the destination index by accounting for items that were removed from before the drop target.
                const itemsBeforeDrop = originalTopLevelIndices.filter(i => i < dropTarget.destIdx).length;
                destIdx -= itemsBeforeDrop;
            }

            // 4. Perform the insertion.
            if (dropTarget.action.includes('insert-into-container')) {
                const container = state.items[destIdx];
                if (!container) { // Failsafe if container is gone
                    dropTarget.action = 'reorder-top'; // Fallback to reordering
                } else {
                    const pagesToAdd = [];
                    itemsToMove.forEach(movedItem => {
                        if (movedItem.pages) pagesToAdd.push(...movedItem.pages); // Unpack containers
                        else pagesToAdd.push(movedItem); // Add single pages
                    });
                    container.pages.splice(dropTarget.innerIdx, 0, ...pagesToAdd);
                    container.expanded = true;
                    container.isMultiPage = true;
                }
            }

            if (dropTarget.action.includes('reorder')) {
                const newItems = itemsToMove.map(movedItem => {
                    // If it's already a container (multi-page or single-page wrapper), move it as is.
                    if (movedItem.pages) return movedItem;
                    // If it's a bare page object, wrap it in a new single-page container.
                    const page = movedItem;
                    return {
                        id: 'loose_' + Date.now() + Math.random().toString(36).substr(2, 5), type: page.type || 'page', name: page.name || 'Page',
                        expanded: true, isMultiPage: false, color: page.originalColor, thumbBg: page.originalThumbBg, pages: [page]
                    };
                }).filter(item => item && item.pages && item.pages.length > 0);

                if (newItems.length > 0) state.items.splice(destIdx, 0, ...newItems);
            }
            state.selected.clear(); render();

        } catch (err) {
            console.error("Drop Error:", err);
            // Ensure render happens to reset confusing state even on error
            render();
        } finally {
            dragSource = null;
            dropTarget = null;
        }
    }

    function updateSelectionVisuals() {
        document.querySelectorAll('.selectable-item').forEach(el => { if (state.selected.has(el.dataset.id)) el.classList.add('is-selected'); else el.classList.remove('is-selected'); });
        dom.statusMsg.innerText = state.selected.size > 0 ? `${state.selected.size} item selected` : "";
        const delBtn = document.getElementById('btn-delete'); if (delBtn) delBtn.disabled = state.selected.size === 0;
    }
    window.handleBgClick = function (e) { if (e.target === dom.gridView || e.target === dom.listView) { state.selected.clear(); updateSelectionVisuals(); } }
    function positionMarkerV(x, y, h) { const r = dom.mainScroll.getBoundingClientRect(); dom.markerV.style.left = (x - r.left - 2) + 'px'; dom.markerV.style.top = (y - r.top + dom.mainScroll.scrollTop) + 'px'; dom.markerV.style.height = h + 'px'; dom.markerV.classList.remove('hidden'); }
    function positionMarkerH(x, w, y) { const r = dom.mainScroll.getBoundingClientRect(); dom.markerH.style.left = (x - r.left) + 'px'; dom.markerH.style.top = (y - r.top + dom.mainScroll.scrollTop - 2) + 'px'; dom.markerH.style.width = w + 'px'; dom.markerH.classList.remove('hidden'); }
    function resetMarkers() { dom.markerV.classList.add('hidden'); dom.markerH.classList.add('hidden'); }

    // --- KEYBOARD HELPER FUNCTIONS ---
    window.rotateSelected = function () {
        if (state.selected.size === 0) return;
        saveState();
        let changed = false;
        state.selected.forEach(id => {
            const item = state.items.find(i => i.id === id);
            if (item) {
                // Rotate all pages in container
                item.pages.forEach(p => { p.rot = (p.rot + 90) % 360; p.thumbSrc = null; });
                changed = true;
            } else {
                // Check if it's a page
                for (const it of state.items) {
                    const p = it.pages.find(pg => pg.id === id);
                    if (p) {
                        p.rot = (p.rot + 90) % 360;
                        p.thumbSrc = null;
                        changed = true;
                        break;
                    }
                }
            }
        });
        if (changed) render();
    }

    function moveSelected(dir) {
        if (!state.lastSelectedId) return;

        // 1. Check if we are moving a Top-Level Item
        // This includes Containers (matched by ID) AND Single-Page Wrappers (matched by Page ID)
        let itemIdx = state.items.findIndex(i => i.id === state.lastSelectedId);
        if (itemIdx === -1) {
            // Check for single-page wrapper where the Page ID is the selected ID
            itemIdx = state.items.findIndex(i => !i.isMultiPage && i.pages.some(p => p.id === state.lastSelectedId));
        }

        if (itemIdx !== -1) {
            const newIdx = itemIdx + dir;
            if (newIdx >= 0 && newIdx < state.items.length) {
                saveState();
                const temp = state.items[itemIdx];
                state.items[itemIdx] = state.items[newIdx];
                state.items[newIdx] = temp;
                render();
                ensureVisible(state.lastSelectedId);
            }
            return;
        }

        // 2. Try moving a page inside a Multi-Page Container
        for (let i = 0; i < state.items.length; i++) {
            const item = state.items[i];
            if (!item.isMultiPage) continue; // Skip single-page wrappers as they are handled above
            const pIdx = item.pages.findIndex(p => p.id === state.lastSelectedId);
            if (pIdx !== -1) {
                const newIdx = pIdx + dir;
                if (newIdx >= 0 && newIdx < item.pages.length) {
                    saveState();
                    const temp = item.pages[pIdx];
                    item.pages[pIdx] = item.pages[newIdx];
                    item.pages[newIdx] = temp;
                    render();
                    ensureVisible(state.lastSelectedId);
                } else {
                    // Move out of container
                    saveState();
                    const [page] = item.pages.splice(pIdx, 1);
                    const newLooseItem = {
                        id: 'loose_' + Date.now() + Math.random().toString(36).substr(2, 5),
                        type: page.type || 'page', name: page.name || 'Page',
                        expanded: true, isMultiPage: false,
                        color: page.originalColor, thumbBg: page.originalThumbBg,
                        pages: [page]
                    };
                    const insertIdx = (dir === -1) ? i : i + 1;
                    state.items.splice(insertIdx, 0, newLooseItem);
                    render();
                    ensureVisible(state.lastSelectedId);
                }
                return;
            }
        }
    }

    function getTopLevelItems() {
        return state.items.map(item => {
            if (!item.isMultiPage && item.pages.length > 0) return item.pages[0].id;
            return item.id;
        });
    }

    function navigateGrid(key, onlyTopLevel) {
        if (!state.lastSelectedId) {
            const visible = onlyTopLevel ? getTopLevelItems() : getVisibleItems();
            if (visible.length > 0) selectId(visible[0]);
            return;
        }

        const currentEl = document.querySelector(`.selectable-item[data-id="${state.lastSelectedId}"]`);
        if (!currentEl) return;

        let currentRect = currentEl.getBoundingClientRect();
        // If container, use header for spatial reference
        if (currentEl.dataset.type === 'container') {
            const isExpanded = state.expandedContainerId === currentEl.dataset.id;
            if (isExpanded) {
                const header = currentEl.firstElementChild;
                if (header) currentRect = header.getBoundingClientRect();
            }
        }

        const currentCenter = {
            x: currentRect.left + currentRect.width / 2,
            y: currentRect.top + currentRect.height / 2
        };

        // Prioritize navigation within the same container for pages
        if (!onlyTopLevel && currentEl.dataset.type === 'card-inner') {
            const parentIdx = parseInt(currentEl.dataset.parentIdx);
            const container = dom.gridView.children[parentIdx];
            if (container) {
                const siblings = Array.from(container.querySelectorAll('.selectable-item'));
                let bestSibling = null;
                let minSiblingDist = Infinity;
                const threshold = 10;

                siblings.forEach(el => {
                    if (el === currentEl) return;
                    const rect = el.getBoundingClientRect();
                    const center = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };

                    let isDir = false;
                    if (key === 'ArrowUp') {
                        if (center.y < currentCenter.y - threshold) isDir = true;
                    } else {
                        if (center.y > currentCenter.y + threshold) isDir = true;
                    }

                    if (isDir) {
                        const dx = center.x - currentCenter.x;
                        const dy = center.y - currentCenter.y;
                        const dist = (dx * dx) + (dy * dy);

                        if (dist < minSiblingDist) {
                            minSiblingDist = dist;
                            bestSibling = el;
                        }
                    }
                });

                if (bestSibling) {
                    selectId(bestSibling.dataset.id);
                    return;
                }
            }
        }

        const allItems = Array.from(dom.gridView.querySelectorAll('.selectable-item'));
        let bestCandidate = null;
        let minDistance = Infinity;

        allItems.forEach(el => {
            if (el.dataset.id === state.lastSelectedId) return;

            if (onlyTopLevel) {
                const type = el.dataset.type;
                if (type !== 'container' && type !== 'card-toplevel') return;
            }

            let rect = el.getBoundingClientRect();
            if (el.dataset.type === 'container') {
                const isExpanded = state.expandedContainerId === el.dataset.id;
                if (isExpanded) {
                    const header = el.firstElementChild;
                    if (header) rect = header.getBoundingClientRect();
                }
            }

            const center = {
                x: rect.left + rect.width / 2,
                y: rect.top + rect.height / 2
            };

            let isDirection = false;
            const threshold = 10;

            if (key === 'ArrowUp') {
                if (center.y < currentCenter.y - threshold) isDirection = true;
            } else {
                if (center.y > currentCenter.y + threshold) isDirection = true;
            }

            if (isDirection) {
                const dx = center.x - currentCenter.x;
                const dy = center.y - currentCenter.y;
                const dist = (dx * dx) + (dy * dy);

                if (dist < minDistance) {
                    minDistance = dist;
                    bestCandidate = el;
                }
            }
        });

        if (bestCandidate) {
            selectId(bestCandidate.dataset.id);
        }
    }

    function navigateSelection(dir, onlyTopLevel) {
        if (state.items.length === 0) return;

        const visible = onlyTopLevel ? getTopLevelItems() : getVisibleItems();
        if (visible.length === 0) return;

        if (!state.lastSelectedId) {
            // If nothing selected: Right/Down -> First, Left/Up -> Last
            const id = (dir === 1) ? visible[0] : visible[visible.length - 1];
            selectId(id);
            return;
        }

        let currIdx = visible.indexOf(state.lastSelectedId);

        if (onlyTopLevel && currIdx === -1) {
            const parent = state.items.find(i => i.pages.some(p => p.id === state.lastSelectedId));
            if (parent) {
                const parentId = (!parent.isMultiPage && parent.pages.length > 0) ? parent.pages[0].id : parent.id;
                currIdx = visible.indexOf(parentId);
            }
        }

        if (currIdx !== -1) {
            let newIdx = currIdx + dir;
            if (newIdx < 0) newIdx = 0;
            if (newIdx >= visible.length) newIdx = visible.length - 1;
            selectId(visible[newIdx]);
        } else {
            // If selection is lost (e.g. inside collapsed folder), select first visible
            selectId(visible[0]);
        }
    }

    function selectId(id) {
        state.selected.clear();
        state.selected.add(id);
        state.lastSelectedId = id;
        updateSelectionVisuals();
        ensureVisible(id);
    }

    function ensureVisible(id) {
        setTimeout(() => {
            const el = document.querySelector(`[data-id="${id}"]`);
            if (el) el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }, 0);
    }

    // Initial load
    const keepExpChk = document.getElementById('keep-expanded-chk');
    if (keepExpChk) keepExpChk.checked = state.keepExpanded;
    if (!state.items) state.items = [];

    if (state.items.length === 0) {
        state.history = ["[]\n"];
    }
    render();
    updateToolbarState();

    // --- CONTEXT MENU LOGIC ---
    dom.window.oncontextmenu = function (e) {
        e.preventDefault();
        hideContextMenus();

        const itemEl = e.target.closest('.selectable-item');
        if (itemEl) {
            const id = itemEl.dataset.id;
            if (!state.selected.has(id)) {
                state.selected.clear();
                state.selected.add(id);
                state.lastSelectedId = id;
                updateSelectionVisuals();
            }

            const menu = dom.itemContextMenu;
            menu.classList.remove('hidden');
            const menuWidth = menu.offsetWidth || 176;
            const menuHeight = menu.offsetHeight || 200;
            let x = e.clientX;
            let y = e.clientY;

            if (x + menuWidth > window.innerWidth) x -= menuWidth;
            if (y + menuHeight > window.innerHeight) y -= menuHeight;

            menu.style.left = x + 'px';
            menu.style.top = y + 'px';

            const groupBtn = document.getElementById('ctx-group-btn');
            if (groupBtn) groupBtn.disabled = state.selected.size < 2;

            const rotateBtn = document.getElementById('ctx-rotate-btn');
            if (rotateBtn) {
                if (state.view === 'list') {
                    rotateBtn.classList.add('hidden');
                } else {
                    rotateBtn.classList.remove('hidden');
                    let hasPdfFile = false;
                    state.selected.forEach(id => {
                        const item = state.items.find(i => i.id === id);
                        if (item && item.type !== 'img') hasPdfFile = true;
                    });
                    rotateBtn.disabled = hasPdfFile;
                }
            }
        } else {
            const menu = dom.bgContextMenu;
            menu.classList.remove('hidden');
            let x = e.clientX;
            let y = e.clientY;
            const menuWidth = menu.offsetWidth || 176;
            const menuHeight = menu.offsetHeight || 150;

            if (x + menuWidth > window.innerWidth) x -= menuWidth;
            if (y + menuHeight > window.innerHeight) y -= menuHeight;

            menu.style.left = x + 'px';
            menu.style.top = y + 'px';

            const undoBtn = document.getElementById('ctx-undo-btn');
            if (undoBtn) undoBtn.disabled = state.history.length <= 1;

            const expandBtn = document.getElementById('ctx-expand-all-btn');
            const collapseBtn = document.getElementById('ctx-collapse-all-btn');
            const expandSep = document.getElementById('ctx-expand-sep');
            const isGridView = state.view === 'grid';
            if (expandBtn) expandBtn.classList.toggle('hidden', isGridView);
            if (collapseBtn) collapseBtn.classList.toggle('hidden', isGridView);
            if (expandSep) expandSep.classList.toggle('hidden', isGridView);
        }
    };

    // --- GROUPING LOGIC ---
    window.groupSelected = function () {
        if (state.selected.size < 2) return;
        saveState();

        const idsToGroup = new Set(state.selected);
        const pagesToGroup = [];
        let firstIdx = state.items.length;

        for (let i = state.items.length - 1; i >= 0; i--) {
            const item = state.items[i];
            if (idsToGroup.has(item.id)) {
                pagesToGroup.unshift(...item.pages);
                state.items.splice(i, 1);
                firstIdx = Math.min(firstIdx, i);
            } else if (item.pages) {
                for (let j = item.pages.length - 1; j >= 0; j--) {
                    if (idsToGroup.has(item.pages[j].id)) {
                        pagesToGroup.unshift(item.pages.splice(j, 1)[0]);
                        firstIdx = Math.min(firstIdx, i);
                    }
                }
            }
        }

        if (pagesToGroup.length > 0) {
            const existingColors = new Set(state.items.map(i => i.color));
            const availableColors = ['bg-red-500', 'bg-blue-500', 'bg-green-500', 'bg-yellow-500', 'bg-purple-500', 'bg-pink-500', 'bg-emerald-500', 'bg-cyan-500', 'bg-indigo-500', 'bg-rose-500'];
            let unusedColors = availableColors.filter(c => !existingColors.has(c));
            if (unusedColors.length === 0) unusedColors = availableColors;
            const newColor = unusedColors[Math.floor(Math.random() * unusedColors.length)];
            const newThumbBg = newColor.replace('-500', '-50');

            // Apply new color ONLY to images (as requested)
            pagesToGroup.forEach(p => {
                if (p.type === 'img') {
                    p.originalColor = newColor;
                    p.originalThumbBg = newThumbBg;
                }
            });

            const newContainer = {
                id: 'group_' + Date.now(),
                type: 'file',
                name: 'New Grouped PDF.pdf',
                expanded: true,
                isMultiPage: true,
                color: newColor,
                thumbBg: newThumbBg,
                pages: pagesToGroup
            };
            state.items.splice(firstIdx, 0, newContainer);
            state.selected.clear();
            state.selected.add(newContainer.id);
            state.lastSelectedId = newContainer.id;
            render();
            hideContextMenus();
        }
    };

    // --- RENAMING LOGIC ---
    window.renameSelected = function () {
        if (state.selected.size === 0) return;
        const id = state.lastSelectedId || Array.from(state.selected)[0];
        window.startRenaming(id);
    };

    window.startRenaming = function (id) {
        const item = findPageObject(id);
        if (!item) return;

        // Find the active view container
        const activeContainer = state.view === 'grid' ? dom.gridView : dom.listView;
        const itemEl = activeContainer.querySelector(`[data-id="${id}"]`);
        if (!itemEl) return;

        const nameEl = itemEl.querySelector('.item-name');
        if (!nameEl) return;

        const oldName = item.name;
        const input = document.createElement('input');
        input.type = 'text';
        input.value = oldName;
        // Fix for selection issues: prevent drag interference
        input.draggable = false;
        input.className = "w-full px-1 py-0.5 text-sm bg-white dark:bg-gray-700 border border-blue-500 rounded outline-none text-[var(--text-main)]";

        const stopProps = (e) => {
            e.stopPropagation();
            if (e.type === 'mousedown' || e.type === 'dragstart') {
                // Prevent drag initiation when clicking/selecting text
                itemEl.draggable = false;
            }
        };
        input.addEventListener('mousedown', stopProps);
        input.addEventListener('mouseup', stopProps);
        input.addEventListener('click', stopProps);
        input.addEventListener('dragstart', stopProps);

        const commit = () => {
            const newName = input.value.trim();
            if (newName && newName !== oldName) {
                saveState();
                item.name = newName;
                render();
            } else {
                nameEl.innerText = oldName;
            }
            itemEl.draggable = true;
        };

        input.onkeydown = (e) => {
            if (e.key === 'Enter') commit();
            if (e.key === 'Escape') {
                nameEl.innerText = oldName;
                itemEl.draggable = true;
            }
        };
        input.onblur = commit;

        nameEl.innerHTML = '';
        nameEl.appendChild(input);
        input.focus();
        input.select();
    };

    // Check for updates silently shortly after launch
    setTimeout(() => window.checkForUpdates(false), 2000);
});