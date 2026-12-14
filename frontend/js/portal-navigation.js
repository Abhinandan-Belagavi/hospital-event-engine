(function () {
  const portal = document.body.dataset.portal;
  const pages = {
    RECEPTIONIST: [
      { id: 'overview', title: 'Reception Overview', icon: '▦', selectors: ['#reception-overview'] },
      { id: 'registration', title: 'Patient Registration', icon: '+', selectors: ['#patient-register-form'] },
      { id: 'records', title: 'Patient Records', icon: '♧', selectors: ['#patients-body'] },
      { id: 'admission', title: 'Admission and Ward Assignment', icon: '▤', selectors: ['#patients-body', '#resource-list', '#reception-beds'] },
      { id: 'doctors', title: 'Doctor Assignment', icon: '♙', selectors: ['#patients-body'] },
      { id: 'emergencies', title: 'Emergency Patients', icon: '!', selectors: ['#reception-emergencies'] },
      { id: 'appointments', title: 'Appointments and Requests', icon: '◷', selectors: ['#events-body', '#event-form', '#reception-appointments'], eventTypes: ['APPOINTMENT_REQUEST'] },
      { id: 'notifications', title: 'Notifications', icon: '♢', selectors: ['#notifications'] }
    ],
    DOCTOR: [
      { id: 'overview', title: 'Doctor Overview', icon: '▦', selectors: ['#doctor-overview'] },
      { id: 'assigned', title: 'Assigned Patients', icon: '♧', selectors: ['#doctor-patients', '#consultation-form', '#doctor-appointments'] },
      { id: 'details', title: 'Patient Details', icon: '♡', selectors: ['#doctor-patients', '#consultation-form', '#doctor-appointments'] },
      { id: 'appointments', title: 'Follow-up Appointments', icon: '◷', selectors: ['#consultation-form', '#doctor-appointments'] },
      { id: 'tests', title: 'Test Orders and Results', icon: '⊕', selectors: ['#doctor-patients', '#doctor-tests'] },
      { id: 'blood-requests', title: 'Blood Requests & Transfusion', icon: '🩸', selectors: ['#doctor-blood-requests', '#doctor-blood-availability'] },
      { id: 'clinical', title: 'Clinical Events', icon: '◷', selectors: ['#event-form', '#events-body'] },
      { id: 'notifications', title: 'Notifications', icon: '♢', selectors: ['#notifications'] }
    ],
    NURSE: [
      { id: 'overview', title: 'Nurse Overview', icon: '▦', selectors: ['#nurse-overview'] },
      { id: 'assigned', title: 'Assigned Patients', icon: '♧', selectors: ['#nurse-patients'] },
      { id: 'details', title: 'Patient Details', icon: '♡', selectors: ['#nurse-patients'] },
      { id: 'tasks', title: 'Nursing Tasks', icon: '✓', selectors: ['#nurse-tests'] },
      { id: 'blood-collections', title: 'Blood Sample Collection', icon: '🩸', selectors: ['#nurse-blood-collections', '#nurse-blood-availability'] },
      { id: 'updates', title: 'Patient Status Updates', icon: '◷', selectors: ['#event-form', '#nurse-tests'] },
      { id: 'notifications', title: 'Notifications', icon: '♢', selectors: ['#notifications'] }
    ],
    BLOOD_BANK_STAFF: [
      { id: 'overview', title: 'Blood Bank Overview', icon: '▦', selectors: ['#blood-bank-overview'] },
      { id: 'requests', title: 'Incoming Requests & Receipts', icon: '📥', selectors: ['#blood-bank-requests'] },
      { id: 'testing', title: 'Laboratory Testing Queue', icon: '🧪', selectors: ['#blood-bank-testing'] },
      { id: 'results', title: 'Published Results & History', icon: '📋', selectors: ['#blood-bank-results'] },
      { id: 'inventory', title: 'Blood Inventory & Storage', icon: '🩸', selectors: ['#blood-bank-inventory', '#blood-inventory-alerts'] },
      { id: 'events', title: 'Blood Events Queue', icon: '◷', selectors: ['#events-body'] },
      { id: 'notifications', title: 'Notifications', icon: '♢', selectors: ['#notifications'] }
    ],
    EMERGENCY_STAFF: [
      { id: 'overview', title: 'Emergency Overview', icon: '▦', selectors: ['#emergency-overview'] },
      { id: 'patients', title: 'Emergency Patients', icon: '!', selectors: ['#events-body', '#emergency-register-form'], eventTypes: ['EMERGENCY_REGISTERED'] },
      { id: 'events', title: 'Emergency Events', icon: '◷', selectors: ['#events-body', '#event-form'], eventTypes: ['EMERGENCY'] },
      { id: 'resources', title: 'Resource Availability', icon: '▤', selectors: ['#resource-list'] },
      { id: 'notifications', title: 'Notifications', icon: '♢', selectors: ['#notifications'] }
    ],
    PATIENT: [
      { id: 'overview', title: 'Patient Overview', icon: '▦', selectors: ['#patient-overview', '#patient-portal-intro'] },
      { id: 'profile', title: 'My Profile', icon: '♙', selectors: ['#patient-profile', '#patient-workflow'] },
      { id: 'appointments', title: 'My Appointments and Requests', icon: '◷', selectors: ['#appointment-form', '#patient-events', '#patient-appointments'], eventTypes: ['APPOINTMENT_REQUEST'] },
      { id: 'tests', title: 'My Test Results', icon: '⊕', selectors: ['#patient-tests'] },
      { id: 'notifications', title: 'My Notifications', icon: '♢', selectors: ['#patient-notifications'] }
    ]
  }[portal];

  if (!pages) return;

  const header = document.querySelector('.site-header');
  const main = document.querySelector('main.page');
  const grid = main?.querySelector('.grid');
  if (!header || !main || !grid) return;

  const shell = document.createElement('div');
  shell.className = 'admin-shell';
  const sidebar = document.createElement('aside');
  sidebar.className = 'admin-sidebar';
  sidebar.id = 'portal-sidebar';
  sidebar.setAttribute('aria-label', `${portal.replaceAll('_', ' ')} navigation`);
  const brand = document.createElement('div');
  brand.className = 'sidebar-brand';
  brand.innerHTML = 'HOSPITAL <span>EVENT ENGINE</span>';
  const nav = document.createElement('nav');
  nav.className = 'admin-nav';
  nav.setAttribute('aria-label', 'Portal pages');

  pages.forEach(page => {
    const link = document.createElement('a');
    link.href = `#${page.id}`;
    link.dataset.portalPage = page.id;
    link.innerHTML = `<span aria-hidden="true">${page.icon}</span>${page.title}`;
    nav.append(link);
    page.selectors.forEach(selector => {
      const card = document.querySelector(selector)?.closest('section.card');
      if (!card) return;
      const assignedPages = (card.dataset.portalPages || '').split(' ').filter(Boolean);
      if (!assignedPages.includes(page.id)) assignedPages.push(page.id);
      card.dataset.portalPages = assignedPages.join(' ');
    });
  });
  sidebar.append(brand, nav);

  const workspace = document.createElement('div');
  workspace.className = 'admin-workspace';
  document.body.insertBefore(shell, header);
  shell.append(sidebar, workspace);
  workspace.append(header, main);
  header.classList.add('admin-topbar');
  header.querySelector('.brand')?.setAttribute('hidden', '');
  header.querySelector('.header-inner')?.classList.add('portal-header-inner');
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'button-secondary button-small admin-menu-toggle';
  toggle.setAttribute('aria-expanded', 'false');
  toggle.setAttribute('aria-controls', sidebar.id);
  toggle.textContent = 'Menu';
  const title = document.createElement('h1');
  title.className = 'admin-current-title';
  title.textContent = pages[0].title;
  header.querySelector('.header-inner').prepend(title);
  header.querySelector('.header-inner').prepend(toggle);
  main.classList.add('admin-page');

  const cards = [...grid.querySelectorAll(':scope > section.card')];
  let activePage = pages[0];

  function filterEventRows() {
    const rows = [...grid.querySelectorAll('[data-event-type]')];
    const visibleRows = rows.filter(row => !activePage.eventTypes ||
      activePage.eventTypes.includes(row.dataset.eventType));
    rows.forEach(row => { row.hidden = !visibleRows.includes(row); });
    const body = grid.querySelector('#events-body');
    const emptyRow = body?.querySelector('[data-event-filter-empty]');
    if (activePage.eventTypes && rows.length && !visibleRows.length && body && !emptyRow) {
      const filteredEmptyRow = document.createElement('tr');
      filteredEmptyRow.dataset.eventFilterEmpty = 'true';
      filteredEmptyRow.innerHTML = '<td colspan="6" class="empty">No events match this page.</td>';
      body.append(filteredEmptyRow);
    } else if ((!activePage.eventTypes || visibleRows.length) && emptyRow) {
      emptyRow.remove();
    }
  }

  function activatePage(id, updateHistory = false) {
    const page = pages.find(item => item.id === id) || pages[0];
    activePage = page;
    document.body.dataset.portalPage = page.id;
    const pageDescription = main.querySelector('.page-heading .subtle');
    if (pageDescription) pageDescription.hidden = page.id !== 'overview';
    cards.forEach(card => {
      card.hidden = !card.dataset.portalPages?.split(' ').includes(page.id);
    });
    nav.querySelectorAll('a').forEach(link => {
      if (link.dataset.portalPage === page.id) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    });
    title.textContent = page.title;
    const pageTitle = main.querySelector('.page-heading h1');
    if (pageTitle) pageTitle.textContent = page.title;
    filterEventRows();
    sidebar.classList.remove('is-open');
    toggle.setAttribute('aria-expanded', 'false');
    if (updateHistory && window.location.hash !== `#${page.id}`) {
      window.history.replaceState(null, '', `#${page.id}`);
    }
  }

  nav.addEventListener('click', event => {
    const link = event.target.closest('a[data-portal-page]');
    if (!link) return;
    event.preventDefault();
    activatePage(link.dataset.portalPage, true);
  });
  toggle.addEventListener('click', () => {
    const open = sidebar.classList.toggle('is-open');
    toggle.setAttribute('aria-expanded', String(open));
  });
  window.addEventListener('hashchange', () => activatePage(window.location.hash.slice(1)));
  new MutationObserver(filterEventRows).observe(grid, { childList: true, subtree: true });
  activatePage(window.location.hash.slice(1) || pages[0].id, true);
}());
