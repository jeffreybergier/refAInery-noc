// @relation(RF-SW-NOC-029, scope=range_start, role=Implementation)
// Read-only view of the active agents and the host Pi catalog.
{
  const status = byId('config-status'), retry = byId('config-retry');
  const reprobe = byId('config-reprobe'), catalogStatus = byId('config-catalog-status');
  const agents = byId('config-agents'), tools = byId('config-tools'), skills = byId('config-skills');
  let hasConfig = false;

  function badgeList(items, className) {
    const wrap = element('div', null, 'd-flex flex-wrap gap-1');
    wrap.append(...(items.length
      ? items.map(item => element('span', item, `badge ${className}`))
      : [element('span', 'none', 'text-body-secondary small')]));
    return wrap;
  }

  function labeled(label, value) {
    const row = element('div', null, 'mt-2');
    row.append(element('div', label, 'config-label mb-1'), value);
    return row;
  }

  function agentItem(agent) {
    const item = element('li', null, 'config-row');
    const details = element('details');
    const summary = element('summary');
    const heading = element('span', null, 'config-row-heading');
    heading.append(element('strong', agent.name), element('code', agent.id, 'small text-body-secondary'),
      element('span', agent.model ?? 'Host default', 'small text-body-secondary'));
    if (agent.root) heading.append(element('span', 'Can start goals', 'config-tag'));
    summary.append(heading);
    const permissions = element('div', null, 'config-row-body');
    permissions.append(labeled('Allowed tools', badgeList(agent.availableTools, 'config-badge')),
      labeled('Can delegate to', badgeList(agent.allowedAgents, 'config-badge')),
      labeled('Skills', agent.skills === null
        ? element('span', 'Profile default (all discovered)', 'text-body-secondary fst-italic')
        : badgeList(agent.skills, 'config-badge')));
    details.append(summary, permissions);
    item.append(details);
    return item;
  }

  // ── Tool catalog ────────────────────────────────────────────────
  const constraintKeys = ['default', 'minimum', 'maximum', 'minLength', 'maxLength', 'pattern', 'additionalProperties'];

  function schemaType(schema) {
    if (!schema || typeof schema !== 'object') return '';
    if (schema.const !== undefined) return JSON.stringify(schema.const);
    if (Array.isArray(schema.enum)) return schema.enum.map(value => JSON.stringify(value)).join(' | ');
    for (const key of ['anyOf', 'oneOf']) {
      if (Array.isArray(schema[key])) return schema[key].map(schemaType).filter(Boolean).join(' | ');
    }
    if (schema.type === 'array') return `${schemaType(schema.items) || 'any'}[]`;
    return schema.type ?? '';
  }

  function schemaRow(name, schema, required) {
    const constraints = schema && typeof schema === 'object'
      ? constraintKeys.filter(key => schema[key] !== undefined)
        .map(key => `${key}: ${JSON.stringify(schema[key])}`).join(', ')
      : '';
    const named = element('td', null, 'align-top'), typed = element('td', null, 'align-top'),
      described = element('td', null, 'align-top');
    named.append(element('code', name),
      element('div', required ? 'required' : 'optional', `small ${required ? 'fw-semibold' : 'text-body-secondary'}`),
      element('div', constraints, 'small text-body-secondary text-break'));
    typed.append(element('code', schemaType(schema) || 'any', 'small'));
    described.append(element('div', schema?.description ?? '', 'small text-break'));
    const row = element('tr');
    row.append(named, typed, described);
    return row;
  }

  function parameterTable(schema) {
    const properties = schema && typeof schema === 'object' ? schema.properties : undefined;
    if (!properties || typeof properties !== 'object' || !Object.keys(properties).length) return null;
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    const table = element('table', null, 'table table-sm config-schema-table mb-2');
    const head = element('tr');
    head.append(...['Parameter', 'Type', 'Description'].map(text => element('th', text, 'small')));
    table.append(element('thead', null, null));
    table.tHead.append(head);
    table.append(element('tbody', null, null));
    table.tBodies[0].append(...Object.entries(properties).map(([name, child]) => schemaRow(name, child, required.has(name))));
    return table;
  }

  function toolItem(tool) {
    const item = element('li', null, 'config-row');
    const summary = element('summary');
    const heading = element('span', null, 'config-row-heading');
    heading.append(element('strong', tool.name),
      element('span', tool.workflow ? 'Workflow' : tool.source, 'config-tag'));
    if (tool.scope !== 'unknown') heading.append(element('span', `${tool.scope}/${tool.origin}`, 'small text-body-secondary'));
    heading.append(element('span', tool.grantedBy.length ? `Granted to ${tool.grantedBy.join(', ')}` : 'Not granted to any agent',
      `small ${tool.grantedBy.length ? 'text-body-secondary' : 'text-warning'}`));
    summary.append(heading);
    const details = element('details');
    const content = element('div', null, 'config-row-body');
    if (tool.description) content.append(element('p', tool.description, 'small mb-2 text-break'));
    for (const guideline of tool.guidelines ?? []) content.append(element('p', `• ${guideline}`, 'small text-body-secondary mb-1'));
    const table = parameterTable(tool.parameters);
    if (table) {
      const params = element('details', null, 'mt-2');
      params.append(element('summary', 'Parameters', 'small text-body-secondary'), table);
      content.append(params);
    }
    if (tool.parameters) {
      const raw = element('details', null, 'mt-2');
      raw.append(element('summary', 'Raw JSON schema', 'small text-body-secondary'),
        element('pre', JSON.stringify(tool.parameters, null, 2), 'config-schema small mb-0'));
      content.append(raw);
    }
    details.append(summary, content);
    item.append(details);
    return item;
  }

  function skillItem(skill) {
    const item = element('li', null, 'config-row');
    const heading = element('div', null, 'config-row-heading');
    heading.append(element('strong', skill.name), element('code', skill.invocation, 'small text-body-secondary'),
      element('span', skill.source, 'config-tag'));
    if (skill.scope !== 'unknown') heading.append(element('span', skill.scope, 'small text-body-secondary'));
    if (skill.grantedBy.length) heading.append(element('span', `Granted to ${skill.grantedBy.join(', ')}`, 'small text-body-secondary'));
    item.append(heading, element('div', skill.description, 'small text-body-secondary text-break'));
    return item;
  }

  const empty = message => element('li', message, 'config-row small text-body-secondary');

  async function load(refresh = false) {
    retry.disabled = reprobe.disabled = true;
    const feedback = refresh ? byId('config-probe-feedback') : status;
    feedback.textContent = refresh ? 'Probing the tool catalog…' : 'Loading active config…';
    try {
      const config = await read(`/api/config${refresh ? '?refresh=1' : ''}`);
      const catalog = config.pi?.catalog;
      byId('config-root').textContent = config.rootAgent ?? 'Not reported';
      byId('config-pi').textContent = config.pi?.version ?? 'Not reported';
      byId('config-meta').hidden = false;
      catalogStatus.textContent = [catalog ? `Last probe: ${displayDate(catalog.probedAt)}` : 'No successful probe reported',
        config.toolCatalogVersion && `Catalog: ${config.toolCatalogVersion}`].filter(Boolean).join(' · ');
      agents.replaceChildren(...(config.agents.length ? config.agents.map(agentItem) : [empty('No agents configured.')]));
      tools.replaceChildren(...(config.tools?.length ? config.tools.map(toolItem) : [empty(config.tools
        ? 'Host Pi reported no tools.' : 'The host Pi tool catalog is unavailable.')]));
      byId('config-skills-note').textContent = catalog ? 'Skills reported by the host Pi.'
        : 'Skills read from the native Pi profile because no catalog probe succeeded.';
      skills.replaceChildren(...(config.skills.length ? config.skills.map(skillItem) : [empty('No profile skills were discovered.')]));
      feedback.textContent = refresh ? (catalog ? 'Catalog refreshed.' : 'No successful catalog probe was reported.') : '';
      if (!hasConfig) {
        const section = location.hash.slice(1);
        if (['agents', 'tools', 'skills'].includes(section)) byId(section).scrollIntoView();
      }
      hasConfig = true;
    } catch (error) {
      feedback.textContent = `${refresh ? 'Could not re-probe the catalog' : 'Could not load Config'}: ${error.message}`;
    } finally {
      retry.hidden = hasConfig;
      retry.disabled = false;
      reprobe.disabled = !hasConfig;
    }
  }

  retry.addEventListener('click', () => load());
  reprobe.addEventListener('click', () => load(true));
  void load();
}
// @relation(RF-SW-NOC-029, scope=range_end)
