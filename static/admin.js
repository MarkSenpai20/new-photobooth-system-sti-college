// Admin Dashboard Logic
let templates = [];
let currentSettings = {};
let jobs = [];
let selectedJobId = null;
let selectedPhotos = [];
let syncInProgress = false;

// Editor State
let editorActive = false;
let canvas, ctx;
let templateImg = null;
let slots = [];
let activeTemplateName = "";
let editorZoom = 1;
let dragStartX = 0;
let dragStartY = 0;
let draggedMidpointSlot = -1;
let draggedMidpointEdge = -1;
let hoverMidpointIndex = -1;

let draggedPoint = null;
let draggedCenterSlotIndex = -1;
let hoverPoint = null;
let hoverCenterSlotIndex = -1;
let activeSlotIndex = -1;

// Drawing mode
let isDrawingMode = false;
let currentDrawingPoints = [];

const POINT_RADIUS = 8;
const CENTER_RADIUS = 10;

function statusMessage(elementId, message, type = '') {
    const element = document.getElementById(elementId);
    element.textContent = message;
    element.className = `status ${type}`;
}

async function apiRequest(url, options = {}) {
    const response = await fetch(url, options);
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || `Request failed (${response.status}).`);
    return payload;
}

async function loadData() {
    const [templateData, settings, jobData] = await Promise.all([
        apiRequest('/api/templates'),
        apiRequest('/api/settings'),
        apiRequest('/api/jobs')
    ]);
    templates = templateData.templates;
    currentSettings = settings;
    jobs = jobData.jobs;

    const select = document.getElementById('templateSelect');
    select.replaceChildren(new Option('None (white background)', ''));
    templates.forEach(t => {
        select.add(new Option(t, t));
    });
    select.value = currentSettings.active_template || '';
    document.getElementById('autoPrint').checked = currentSettings.auto_print || false;
    document.getElementById('copiesSelect').value = String(currentSettings.copies || 1);
    renderJobs();
}

function renderJobs() {
    const list = document.getElementById('jobList');
    list.replaceChildren();
    if (!jobs.length) {
        list.innerHTML = '<div class="empty-state">No uploads yet. Sync cloud uploads or add photos from this computer.</div>';
        selectedJobId = null;
        selectedPhotos = [];
        renderPhotos();
        return;
    }
    jobs.forEach(job => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = `job-item${job.id === selectedJobId ? ' active' : ''}`;
        button.append(document.createTextNode(job.name || 'Photo upload'));
        const details = document.createElement('small');
        const created = new Date(job.created_at);
        details.textContent = `${job.photos.length} photo${job.photos.length === 1 ? '' : 's'} · ${Number.isNaN(created.getTime()) ? '' : created.toLocaleString()}`;
        button.append(details);
        button.addEventListener('click', () => {
            selectedJobId = job.id;
            selectedPhotos = [];
            document.getElementById('resultArea').hidden = true;
            renderJobs();
            renderPhotos();
        });
        list.append(button);
    });
    if (!selectedJobId || !jobs.some(job => job.id === selectedJobId)) {
        selectedJobId = jobs[0].id;
        selectedPhotos = [];
        renderJobs();
    }
    renderPhotos();
}

function renderPhotos() {
    const job = jobs.find(item => item.id === selectedJobId);
    const grid = document.getElementById('photoGrid');
    grid.replaceChildren();
    if (!job) {
        document.getElementById('activeJobTitle').textContent = 'Choose a job';
        document.getElementById('activeJobMeta').textContent = 'Photos from selected uploads will appear here.';
        grid.innerHTML = '<div class="empty-state">No job selected.</div>';
        updateGenerateButton();
        return;
    }
    document.getElementById('activeJobTitle').textContent = job.name || 'Photo upload';
    document.getElementById('activeJobMeta').textContent =
        `${job.photos.length} uploaded photo${job.photos.length === 1 ? '' : 's'} · Selection order determines strip order.`;
    if (!job.photos.length) {
        grid.innerHTML = '<div class="empty-state">This upload has no image files.</div>';
        updateGenerateButton();
        return;
    }
    job.photos.forEach(filename => {
        const selectedIndex = selectedPhotos.indexOf(filename);
        const card = document.createElement('button');
        card.type = 'button';
        card.className = `photo-card${selectedIndex >= 0 ? ' selected' : ''}`;
        const image = document.createElement('img');
        image.src = `/api/jobs/${encodeURIComponent(job.id)}/photos/${encodeURIComponent(filename)}`;
        image.alt = filename;
        image.loading = 'lazy';
        const label = document.createElement('span');
        label.textContent = `${selectedIndex >= 0 ? `${selectedIndex + 1}. ` : ''}${filename}`;
        card.append(image, label);
        card.addEventListener('click', () => {
            const index = selectedPhotos.indexOf(filename);
            if (index >= 0) selectedPhotos.splice(index, 1);
            else selectedPhotos.push(filename);
            renderPhotos();
        });
        grid.append(card);
    });
    updateGenerateButton();
}

function updateGenerateButton() {
    document.getElementById('generateButton').disabled = !selectedJobId || selectedPhotos.length === 0;
    updateLayoutPreviewButton();
}

function updateLayoutPreviewButton() {
    const button = document.getElementById('previewLayoutButton');
    if (button) button.disabled = !selectedJobId || selectedPhotos.length === 0;
}

async function previewCurrentLayout() {
    if (!selectedJobId || !selectedPhotos.length) return;
    const button = document.getElementById('previewLayoutButton');
    const status = document.getElementById('layoutPreviewStatus');
    button.disabled = true;
    status.textContent = 'Rendering preview…';
    try {
        const result = await apiRequest(`/api/jobs/${encodeURIComponent(selectedJobId)}/preview`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                selected_photos: selectedPhotos,
                template: activeTemplateName,
                slots
            })
        });
        const image = document.getElementById('layoutPreview');
        image.src = `${result.preview_url}?t=${Date.now()}`;
        image.hidden = false;
        status.textContent = 'Preview updated with the current slot layout.';
    } catch (error) {
        status.textContent = error.message;
    } finally {
        button.disabled = false;
        updateLayoutPreviewButton();
    }
}

async function syncCloud(showSuccess = true) {
    if (syncInProgress) return;
    syncInProgress = true;
    const button = document.getElementById('syncButton');
    button.disabled = true;
    if (showSuccess) statusMessage('syncStatus', 'Checking for cloud uploads…');
    try {
        const result = await apiRequest('/api/portal/sync', { method: 'POST' });
        await loadData();
        statusMessage(
            'syncStatus',
            result.pulled.length ? `Received ${result.pulled.length} upload job${result.pulled.length === 1 ? '' : 's'}.` : (showSuccess ? 'No new uploads.' : ''),
            'success'
        );
    } catch (error) {
        if (showSuccess) statusMessage('syncStatus', error.message, 'error');
    } finally {
        button.disabled = false;
        syncInProgress = false;
    }
}

async function createUploadInvite() {
    const button = document.getElementById('createInviteButton');
    button.disabled = true;
    statusMessage('syncStatus', 'Creating a private upload link…');
    try {
        const result = await apiRequest('/api/portal/invite', { method: 'POST' });
        const input = document.getElementById('inviteLink');
        input.value = result.upload_url;
        input.hidden = false;
        document.getElementById('copyInviteButton').hidden = false;
        statusMessage('syncStatus', 'Upload link created. It expires in 24 hours and accepts one upload.', 'success');
    } catch (error) {
        statusMessage('syncStatus', error.message, 'error');
    } finally {
        button.disabled = false;
    }
}

async function addLocalJob() {
    const files = document.getElementById('localFiles').files;
    if (!files.length) {
        statusMessage('syncStatus', 'Choose one or more images first.', 'error');
        return;
    }
    const form = new FormData();
    form.append('name', document.getElementById('localJobName').value || 'Local upload');
    Array.from(files).forEach(file => form.append('photos', file));
    try {
        const result = await apiRequest('/api/jobs', { method: 'POST', body: form });
        selectedJobId = result.job.id;
        document.getElementById('localFiles').value = '';
        document.getElementById('localJobName').value = '';
        await loadData();
        statusMessage('syncStatus', 'Local photo job added.', 'success');
    } catch (error) {
        statusMessage('syncStatus', error.message, 'error');
    }
}

async function generatePrintFiles() {
    if (!selectedJobId || !selectedPhotos.length) return;
    const button = document.getElementById('generateButton');
    button.disabled = true;
    statusMessage('syncStatus', 'Generating strip and print PDF…');
    try {
        const result = await apiRequest(`/api/jobs/${encodeURIComponent(selectedJobId)}/generate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                selected_photos: selectedPhotos,
                template: document.getElementById('templateSelect').value,
                copies: Number(document.getElementById('copiesSelect').value)
            })
        });
        const stripUrl = `${result.strip_url}?t=${Date.now()}`;
        document.getElementById('resultPreview').src = stripUrl;
        document.getElementById('stripLink').href = result.strip_url;
        document.getElementById('pdfLink').href = result.pdf_url;
        document.getElementById('resultArea').hidden = false;
        statusMessage(
            'syncStatus',
            result.warning || 'Print files are ready.',
            result.warning ? 'error' : 'success'
        );
    } catch (error) {
        statusMessage('syncStatus', error.message, 'error');
    } finally {
        button.disabled = false;
        updateGenerateButton();
    }
}

async function saveSettings() {
    try {
        await apiRequest('/api/settings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                active_template: document.getElementById('templateSelect').value,
                auto_print: document.getElementById('autoPrint').checked,
                copies: Number(document.getElementById('copiesSelect').value)
            })
        });
        statusMessage('settingsStatus', 'Settings saved.', 'success');
    } catch (error) {
        statusMessage('settingsStatus', error.message, 'error');
    }
}

async function uploadTemplate() {
    const file = document.getElementById('templateFile').files[0];
    if (!file) return statusMessage('settingsStatus', 'Choose a PNG template first.', 'error');
    const formData = new FormData();
    formData.append('template', file);
    try {
        await apiRequest('/api/templates', { method: 'POST', body: formData });
        await loadData();
        statusMessage('settingsStatus', 'Template uploaded.', 'success');
    } catch (error) {
        statusMessage('settingsStatus', error.message, 'error');
    }
}

async function createPlainTemplate() {
    const name = document.getElementById('plainName').value;
    const width = document.getElementById('plainWidth').value;
    const height = document.getElementById('plainHeight').value;
    
    if (!name) return statusMessage('settingsStatus', 'Enter a name for the blank template.', 'error');
    
    try {
        const result = await apiRequest('/api/templates/create_plain', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name, width, height })
        });
        await loadData();
        document.getElementById('templateSelect').value = result.filename;
        statusMessage('settingsStatus', 'Blank template created.', 'success');
    } catch (error) {
        statusMessage('settingsStatus', error.message, 'error');
    }
}

window.onload = () => {
    loadData().catch(error => statusMessage('syncStatus', error.message, 'error'));
    document.getElementById('createInviteButton').addEventListener('click', createUploadInvite);
    document.getElementById('syncButton').addEventListener('click', () => syncCloud(true));
    document.getElementById('copyInviteButton').addEventListener('click', async () => {
        try {
            await navigator.clipboard.writeText(document.getElementById('inviteLink').value);
            statusMessage('syncStatus', 'Private upload link copied.', 'success');
        } catch (error) {
            statusMessage('syncStatus', `Unable to copy link: ${error.message}`, 'error');
        }
    });
    document.getElementById('localUploadButton').addEventListener('click', addLocalJob);
    document.getElementById('selectAllButton').addEventListener('click', () => {
        const job = jobs.find(item => item.id === selectedJobId);
        selectedPhotos = job && selectedPhotos.length !== job.photos.length ? [...job.photos] : [];
        renderPhotos();
    });
    document.getElementById('generateButton').addEventListener('click', generatePrintFiles);
    document.getElementById('saveSettingsButton').addEventListener('click', saveSettings);
    document.getElementById('uploadTemplateButton').addEventListener('click', uploadTemplate);
    document.getElementById('createPlainButton').addEventListener('click', createPlainTemplate);
    document.getElementById('openEditorButton').addEventListener('click', openEditor);
    document.getElementById('closeEditorButton').addEventListener('click', closeEditor);
    document.getElementById('saveLayoutButton').addEventListener('click', saveLayout);
    document.getElementById('previewLayoutButton').addEventListener('click', previewCurrentLayout);
    document.getElementById('drawModeBtn').addEventListener('click', toggleDrawMode);
    document.getElementById('addSlotButton').addEventListener('click', addSlot);
    document.getElementById('zoomInButton').addEventListener('click', () => setZoom(editorZoom * 1.2));
    document.getElementById('zoomOutButton').addEventListener('click', () => setZoom(editorZoom / 1.2));
    document.getElementById('fitCanvasButton').addEventListener('click', fitCanvas);
    document.getElementById('templateSelect').addEventListener('change', () => {
        document.getElementById('settingsStatus').textContent = '';
    });
    window.setInterval(() => syncCloud(false), 30000);
};

// --- VISUAL EDITOR ---

async function openEditor() {
    activeTemplateName = document.getElementById('templateSelect').value;
    if (!activeTemplateName) {
        statusMessage('settingsStatus', 'Select a template before opening the layout editor.', 'error');
        return;
    }
    
    document.getElementById('editorModal').classList.add('active');
    editorActive = true;
    
    canvas = document.getElementById('editorCanvas');
    ctx = canvas.getContext('2d');
    
    // Load config
    try {
        const data = await apiRequest(`/api/templates/${encodeURIComponent(activeTemplateName)}/config`);
        slots = data.slots || [];
    } catch (error) {
        statusMessage('settingsStatus', error.message, 'error');
        closeEditor();
        return;
    }

    templateImg = new Image();
    templateImg.onload = () => {
        canvas.width = templateImg.width;
        canvas.height = templateImg.height;
        fitCanvas();
        initCanvasEvents();
        renderEditor();
        renderSlotPanel();
    };
    templateImg.onerror = () => {
        statusMessage('settingsStatus', 'Unable to load the selected template image.', 'error');
        closeEditor();
    };
    templateImg.src = `/api/templates/${encodeURIComponent(activeTemplateName)}`;
}

function setZoom(nextZoom) {
    if (!canvas || !templateImg) return;
    editorZoom = Math.min(3, Math.max(0.08, nextZoom));
    canvas.style.width = `${canvas.width * editorZoom}px`;
    canvas.style.height = `${canvas.height * editorZoom}px`;
    document.getElementById('zoomLabel').textContent = `${Math.round(editorZoom * 100)}%`;
}

function fitCanvas() {
    if (!canvas || !templateImg) return;
    const container = canvas.parentElement;
    const availableWidth = Math.max(100, container.clientWidth - 48);
    const availableHeight = Math.max(100, container.clientHeight - 48);
    setZoom(Math.min(availableWidth / canvas.width, availableHeight / canvas.height, 1));
}

function closeEditor() {
    document.getElementById('editorModal').classList.remove('active');
    editorActive = false;
    isDrawingMode = false;
    currentDrawingPoints = [];
}

function addSlot() {
    const w = canvas.width;
    const h = canvas.height;
    const mw = Math.min(300, w * 0.6); const mh = Math.min(400, h * 0.2);
    const cx = w/2; const cy = h/2;
    
    slots.push({
        id: "Slot " + (slots.length + 1),
        shape: 'rect',
        points: [
            {x: cx - mw/2, y: cy - mh/2},
            {x: cx + mw/2, y: cy - mh/2},
            {x: cx + mw/2, y: cy + mh/2},
            {x: cx - mw/2, y: cy + mh/2}
        ]
    });
    activeSlotIndex = slots.length - 1;
    renderSlotPanel();
    renderEditor();
}

function toggleDrawMode() {
    if (isDrawingMode) {
        if (currentDrawingPoints.length > 2) {
            slots.push({
                id: "Slot " + (slots.length + 1),
                shape: 'rect',
                points: [...currentDrawingPoints]
            });
            activeSlotIndex = slots.length - 1;
            renderSlotPanel();
        }
        isDrawingMode = false;
        currentDrawingPoints = [];
    } else {
        isDrawingMode = true;
        currentDrawingPoints = [];
        activeSlotIndex = -1;
        renderSlotPanel();
    }
    
    document.getElementById('drawModeBtn').style.background = isDrawingMode ? '#e67e22' : '#9b59b6';
    document.getElementById('drawModeBtn').innerText = isDrawingMode ? 'Finish Polygon' : 'Draw Polygon Mask';
    renderEditor();
}

function removeSlot(index) {
    slots.splice(index, 1);
    activeSlotIndex = -1;
    renderSlotPanel();
    renderEditor();
}

function duplicateSlot(index) {
    const s = slots[index];
    const newPoints = s.points.map(p => ({ x: p.x + 20, y: p.y + 20 }));
    slots.push({
        id: "Slot " + (slots.length + 1),
        shape: s.shape,
        points: newPoints
    });
    activeSlotIndex = slots.length - 1;
    renderSlotPanel();
    renderEditor();
}

window.duplicateSlot = duplicateSlot;
window.removeSlot = removeSlot;

function moveSlot(index, direction) {
    const destination = index + direction;
    if (destination < 0 || destination >= slots.length) return;
    [slots[index], slots[destination]] = [slots[destination], slots[index]];
    activeSlotIndex = destination;
    renderSlotPanel();
    renderEditor();
}

window.moveSlot = moveSlot;

function renderSlotPanel() {
    const panel = document.getElementById('slotPanel');
    panel.replaceChildren();
    const heading = document.createElement('h3');
    heading.textContent = `Photo slots (${slots.length})`;
    panel.append(heading);
    
    if(slots.length === 0) {
        const empty = document.createElement('p');
        empty.textContent = 'Add a rectangular slot or draw a polygon on the template.';
        panel.append(empty);
        return;
    }
    
    slots.forEach((s, i) => {
        const div = document.createElement('div');
        div.className = `slot-item${i === activeSlotIndex ? ' active' : ''}`;
        if(i === activeSlotIndex) div.style.border = "2px solid #2ecc71";
        
        const title = document.createElement('h4');
        title.textContent = s.id || `Slot ${i + 1}`;
        const label = document.createElement('label');
        label.textContent = 'Photo mask';
        const shapeSelect = document.createElement('select');
        shapeSelect.setAttribute('aria-label', `Slot ${i + 1} mask`);
        shapeSelect.add(new Option('Perspective / polygon', 'rect'));
        shapeSelect.add(new Option('Circle / ellipse', 'circle'));
        shapeSelect.add(new Option('Star', 'star'));
        shapeSelect.value = s.shape === 'rectangle' ? 'rect' : s.shape;
        shapeSelect.addEventListener('change', () => {
            s.shape = shapeSelect.value;
            renderEditor();
        });
        const actions = document.createElement('div');
        actions.className = 'slot-actions';
        const actionItems = [
            ['↑', 'Move slot earlier', () => moveSlot(i, -1), i === 0],
            ['↓', 'Move slot later', () => moveSlot(i, 1), i === slots.length - 1],
            ['Duplicate', 'Duplicate slot', () => duplicateSlot(i), false],
            ['Delete', 'Delete slot', () => removeSlot(i), false]
        ];
        actionItems.forEach(([text, titleText, handler, disabled]) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = text;
            button.title = titleText;
            button.disabled = disabled;
            button.addEventListener('click', handler);
            actions.append(button);
        });
        div.append(title, label, shapeSelect, actions);
        div.addEventListener('click', (event) => {
            if (event.target.closest('button, select')) return;
            activeSlotIndex = i;
            renderSlotPanel();
            renderEditor();
        });
        panel.appendChild(div);
    });
}

window.updateSlotShape = (idx, val) => {
    slots[idx].shape = val;
    renderEditor();
}

async function saveLayout() {
    try {
        await apiRequest(`/api/templates/${encodeURIComponent(activeTemplateName)}/config`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({slots})
        });
        statusMessage('settingsStatus', 'Layout saved. Photo-slot order determines image placement.', 'success');
        closeEditor();
    } catch (error) {
        statusMessage('settingsStatus', error.message, 'error');
    }
}

function getCenter(points) {
    let cx = 0, cy = 0;
    points.forEach(p => { cx += p.x; cy += p.y; });
    return {x: cx / points.length, y: cy / points.length};
}

function clampSlotPoints(slot) {
    slot.points.forEach(point => {
        point.x = Math.min(canvas.width, Math.max(0, point.x));
        point.y = Math.min(canvas.height, Math.max(0, point.y));
    });
}

// Canvas interactions
function initCanvasEvents() {
    canvas.oncontextmenu = (e) => {
        e.preventDefault();
        if(isDrawingMode) {
            toggleDrawMode();
        }
    };

    let dragStartMidX = 0;
    let dragStartMidY = 0;

    canvas.onpointerdown = e => {
        if(e.button !== 0) return; // Left click only
        canvas.setPointerCapture(e.pointerId);
        const {x, y} = getMousePos(e);
        
        if(isDrawingMode) {
            currentDrawingPoints.push({x, y});
            renderEditor();
            return;
        }

        // Check corner points first
        for(let i=slots.length-1; i>=0; i--) {
            for(let p=0; p<slots[i].points.length; p++) {
                const pt = slots[i].points[p];
                if(dist(x, y, pt.x, pt.y) < POINT_RADIUS * 2) {
                    draggedPoint = pt;
                    activeSlotIndex = i;
                    renderSlotPanel();
                    return;
                }
            }
        }
            
        // Check center handles
        for(let i=slots.length-1; i>=0; i--) {
            const c = getCenter(slots[i].points);
            if(dist(x, y, c.x, c.y) < CENTER_RADIUS * 2) {
                draggedCenterSlotIndex = i;
                activeSlotIndex = i;
                dragStartX = x;
                dragStartY = y;
                renderSlotPanel();
                return;
            }
        }

        // Check edge midpoints (only for 4-point rects)
        for(let i=slots.length-1; i>=0; i--) {
            const pts = slots[i].points;
            if(pts.length === 4) {
                for(let j=0; j<4; j++) {
                    const p1 = pts[j];
                    const p2 = pts[(j+1)%4];
                    const mx = (p1.x + p2.x) / 2;
                    const my = (p1.y + p2.y) / 2;
                    if(dist(x, y, mx, my) < POINT_RADIUS * 2) {
                        draggedMidpointSlot = i;
                        draggedMidpointEdge = j; // 0=Top, 1=Right, 2=Bottom, 3=Left
                        activeSlotIndex = i;
                        dragStartMidX = x;
                        dragStartMidY = y;
                        renderSlotPanel();
                        return;
                    }
                }
            }
        }
    };
    
    canvas.onpointermove = e => {
        const {x, y} = getMousePos(e);
        
        if(isDrawingMode) return;

        if(draggedPoint) {
            draggedPoint.x = x;
            draggedPoint.y = y;
            renderEditor();
            return;
        }
        
        if(draggedCenterSlotIndex !== -1) {
            const dx = x - dragStartX;
            const dy = y - dragStartY;
            slots[draggedCenterSlotIndex].points.forEach(p => {
                p.x += dx;
                p.y += dy;
            });
            clampSlotPoints(slots[draggedCenterSlotIndex]);
            dragStartX = x;
            dragStartY = y;
            renderEditor();
            return;
        }

        if(draggedMidpointSlot !== -1) {
            const dx = x - dragStartMidX;
            const dy = y - dragStartMidY;
            const pts = slots[draggedMidpointSlot].points;
            const j = draggedMidpointEdge; // 0=Top, 1=Right, 2=Bottom, 3=Left
            
            if (j === 0) { // Top edge -> change Y of TL (0) and TR (1)
                pts[0].y += dy; pts[1].y += dy;
            } else if (j === 1) { // Right edge -> change X of TR (1) and BR (2)
                pts[1].x += dx; pts[2].x += dx;
            } else if (j === 2) { // Bottom edge -> change Y of BR (2) and BL (3)
                pts[2].y += dy; pts[3].y += dy;
            } else if (j === 3) { // Left edge -> change X of BL (3) and TL (0)
                pts[3].x += dx; pts[0].x += dx;
            }
            clampSlotPoints(slots[draggedMidpointSlot]);
            
            dragStartMidX = x;
            dragStartMidY = y;
            renderEditor();
            return;
        }
        
        // Hover state
        hoverPoint = null;
        hoverCenterSlotIndex = -1;
        hoverMidpointIndex = -1;
        for(let i=0; i<slots.length; i++) {
            const s = slots[i];
            const c = getCenter(s.points);
            if(dist(x, y, c.x, c.y) < CENTER_RADIUS * 2) hoverCenterSlotIndex = i;
            
            if(s.points.length === 4) {
                for(let j=0; j<4; j++) {
                    const mx = (s.points[j].x + s.points[(j+1)%4].x) / 2;
                    const my = (s.points[j].y + s.points[(j+1)%4].y) / 2;
                    if(dist(x, y, mx, my) < POINT_RADIUS * 2) {
                        hoverMidpointIndex = j;
                        hoverCenterSlotIndex = -1;
                    }
                }
            }

            for(let pt of s.points) {
                if(dist(x, y, pt.x, pt.y) < POINT_RADIUS * 2) {
                    hoverPoint = pt;
                    hoverCenterSlotIndex = -1;
                    hoverMidpointIndex = -1;
                }
            }
        }
        canvas.style.cursor = (hoverPoint || hoverCenterSlotIndex !== -1 || hoverMidpointIndex !== -1) ? 'grab' : 'crosshair';
        renderEditor();
    };
    
    canvas.onpointerup = () => { draggedPoint = null; draggedCenterSlotIndex = -1; draggedMidpointSlot = -1; };
    canvas.onpointercancel = () => { draggedPoint = null; draggedCenterSlotIndex = -1; draggedMidpointSlot = -1; };
    canvas.onpointerleave = () => { hoverPoint = null; hoverCenterSlotIndex = -1; hoverMidpointIndex = -1; renderEditor(); };

    // Keyboard nudge
    if (!canvas.dataset.keyboardBound) {
        document.addEventListener('keydown', e => {
            if(!editorActive || activeSlotIndex === -1 || isDrawingMode) return;
            const step = e.shiftKey ? 10 : 1;
            let dx = 0, dy = 0;
            if(e.key === 'ArrowUp') dy = -step;
            if(e.key === 'ArrowDown') dy = step;
            if(e.key === 'ArrowLeft') dx = -step;
            if(e.key === 'ArrowRight') dx = step;
            if(dx !== 0 || dy !== 0) {
                e.preventDefault();
                slots[activeSlotIndex].points.forEach(p => { p.x += dx; p.y += dy; });
                clampSlotPoints(slots[activeSlotIndex]);
                renderEditor();
            }
        });
        canvas.dataset.keyboardBound = 'true';
    }
}

function nudgeActiveSlot(dx, dy) {
    if(activeSlotIndex === -1) return;
    slots[activeSlotIndex].points.forEach(p => { p.x += dx; p.y += dy; });
    clampSlotPoints(slots[activeSlotIndex]);
    renderEditor();
}

window.nudgeActiveSlot = nudgeActiveSlot;

function getMousePos(evt) {
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    return {
        x: Math.min(canvas.width, Math.max(0, (evt.clientX - rect.left) * scaleX)),
        y: Math.min(canvas.height, Math.max(0, (evt.clientY - rect.top) * scaleY))
    };
}

function dist(x1,y1,x2,y2) {
    return Math.sqrt((x2-x1)**2 + (y2-y1)**2);
}

function renderEditor() {
    ctx.clearRect(0,0, canvas.width, canvas.height);
    
    ctx.globalAlpha = 0.5;
    ctx.drawImage(templateImg, 0, 0);
    ctx.globalAlpha = 1.0;
    
    // Draw slots
    slots.forEach((s, i) => {
        const pts = s.points;
        const isActive = (i === activeSlotIndex);
        
        ctx.beginPath();
        if(s.shape === 'circle' && pts.length === 4) {
            let min_x = Math.min(pts[0].x, pts[1].x, pts[2].x, pts[3].x);
            let max_x = Math.max(pts[0].x, pts[1].x, pts[2].x, pts[3].x);
            let min_y = Math.min(pts[0].y, pts[1].y, pts[2].y, pts[3].y);
            let max_y = Math.max(pts[0].y, pts[1].y, pts[2].y, pts[3].y);
            let cx = (min_x + max_x) / 2;
            let cy = (min_y + max_y) / 2;
            let rx = (max_x - min_x) / 2;
            let ry = (max_y - min_y) / 2;
            ctx.ellipse(cx, cy, rx, ry, 0, 0, 2 * Math.PI);
        } else if(s.shape === 'star' && pts.length === 4) {
            let min_x = Math.min(pts[0].x, pts[1].x, pts[2].x, pts[3].x);
            let max_x = Math.max(pts[0].x, pts[1].x, pts[2].x, pts[3].x);
            let min_y = Math.min(pts[0].y, pts[1].y, pts[2].y, pts[3].y);
            let max_y = Math.max(pts[0].y, pts[1].y, pts[2].y, pts[3].y);
            let cx = (min_x + max_x) / 2;
            let cy = (min_y + max_y) / 2;
            let tw = max_x - min_x, th = max_y - min_y;
            let r_out = Math.min(tw, th) / 2;
            let r_in = r_out * 0.4;
            for (let j = 0; j < 10; j++) {
                let r = (j % 2 === 0) ? r_out : r_in;
                let angle = Math.PI/2 - j * (Math.PI/5);
                let px = cx + r * Math.cos(angle);
                let py = cy - r * Math.sin(angle);
                if (j === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
            }
        } else {
            ctx.moveTo(pts[0].x, pts[0].y);
            for(let k=1; k<pts.length; k++) ctx.lineTo(pts[k].x, pts[k].y);
        }
        ctx.closePath();
        
        ctx.fillStyle = isActive ? 'rgba(46, 204, 113, 0.3)' : 'rgba(52, 152, 219, 0.3)';
        ctx.fill();
        ctx.strokeStyle = isActive ? '#2ecc71' : '#3498db';
        ctx.lineWidth = 4;
        ctx.stroke();

        // Always draw the perspective bounding box faintly if it's not a rect
        if(s.shape !== 'rect' && pts.length === 4) {
            ctx.beginPath();
            ctx.moveTo(pts[0].x, pts[0].y);
            for(let k=1; k<pts.length; k++) ctx.lineTo(pts[k].x, pts[k].y);
            ctx.closePath();
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.5)';
            ctx.lineWidth = 1;
            ctx.setLineDash([5, 5]);
            ctx.stroke();
            ctx.setLineDash([]);
        }
        
        pts.forEach((pt, pi) => {
            ctx.beginPath();
            ctx.arc(pt.x, pt.y, POINT_RADIUS, 0, 2*Math.PI);
            ctx.fillStyle = (pt === hoverPoint || pt === draggedPoint) ? '#e74c3c' : '#fff';
            ctx.fill();
            ctx.stroke();
        });

        if(pts.length === 4) {
            for(let j=0; j<4; j++) {
                const mx = (pts[j].x + pts[(j+1)%4].x) / 2;
                const my = (pts[j].y + pts[(j+1)%4].y) / 2;
                ctx.beginPath();
                ctx.rect(mx - 6, my - 6, 12, 12);
                ctx.fillStyle = (isActive) ? '#3498db' : '#95a5a6';
                ctx.fill();
                ctx.stroke();
            }
        }
        
        // Draw Center handle
        const c = getCenter(pts);
        ctx.beginPath();
        ctx.arc(c.x, c.y, CENTER_RADIUS, 0, 2*Math.PI);
        ctx.fillStyle = (i === hoverCenterSlotIndex || i === draggedCenterSlotIndex) ? '#e67e22' : '#f1c40f';
        ctx.fill();
        ctx.stroke();
        
        ctx.fillStyle = '#000';
        ctx.font = 'bold 20px Arial';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(i+1, c.x, c.y);
    });

    // Draw active polygon mode
    if(isDrawingMode && currentDrawingPoints.length > 0) {
        ctx.beginPath();
        ctx.moveTo(currentDrawingPoints[0].x, currentDrawingPoints[0].y);
        for(let k=1; k<currentDrawingPoints.length; k++) ctx.lineTo(currentDrawingPoints[k].x, currentDrawingPoints[k].y);
        ctx.strokeStyle = '#9b59b6';
        ctx.lineWidth = 4;
        ctx.stroke();
        
        currentDrawingPoints.forEach(pt => {
            ctx.beginPath();
            ctx.arc(pt.x, pt.y, POINT_RADIUS, 0, 2*Math.PI);
            ctx.fillStyle = '#9b59b6';
            ctx.fill();
        });
    }
}
