// API da Plataforma TOEFL · English With Denise
// Rotas (todas em /api/toefl?acao=...):
//   config    → devolve o Google Client ID para a página
//   login     → confere o login Google, cria/atualiza o aluno no Notion e devolve uma sessão
//   enviar    → grava o resultado de um simulado no Notion (precisa da sessão)
//   historico → devolve os resultados do aluno logado (precisa da sessão)
//   setup     → cria as bases "TOEFL Alunos" e "TOEFL Resultados" no Notion (uma vez só)
//
// Variáveis de ambiente na Vercel:
//   NOTION_TOKEN          token da integração do Notion
//   GOOGLE_CLIENT_ID      Client ID do Google (o mesmo do app, com o domínio novo autorizado)
//   SESSION_SECRET        qualquer frase longa e secreta (assina as sessões dos alunos)
//   SETUP_KEY             senha para rodar o setup
//   NOTION_PARENT_PAGE    página do Notion onde as bases serão criadas (só para o setup)
//   TOEFL_ALUNOS_DB       ID da base de alunos (o setup devolve)
//   TOEFL_RESULTADOS_DB   ID da base de resultados (o setup devolve)
//   ACESSO_RESTRITO       opcional: "1" = aluno novo entra como "Pendente" até você liberar

const crypto = require('crypto');

const NOTION_API = 'https://api.notion.com/v1';
const env = k => (process.env[k] || '').trim();
// Aceita o ID puro, com hífens ou o link inteiro do Notion e devolve só o ID de 32 caracteres.
const idNotion = k => {
  const bruto = env(k).replace(/-/g, '');
  const m = bruto.match(/[0-9a-f]{32}/i);
  if (!m) throw new Error(`Variável ${k} vazia ou inválida na Vercel`);
  return m[0];
};
const nHeaders = () => ({
  Authorization: `Bearer ${env('NOTION_TOKEN') || env('REACT_APP_NOTION_TOKEN')}`,
  'Notion-Version': '2022-06-28',
  'Content-Type': 'application/json',
});
async function notion(path, method = 'GET', body) {
  if (!env('NOTION_TOKEN') && !env('REACT_APP_NOTION_TOKEN')) throw new Error('Variável NOTION_TOKEN vazia na Vercel');
  const r = await fetch(NOTION_API + path, { method, headers: nHeaders(), body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Notion: ${j.message || r.status}`);
  return j;
}

const NOMES = { reading: 'Reading', listening: 'Listening', writing: 'Writing', speaking: 'Speaking' };
const cut = (s, n = 1990) => String(s ?? '').slice(0, n);
const rich = s => [{ text: { content: cut(s) } }];
const plain = p => (p && (p.title || p.rich_text) || []).map(t => t.plain_text).join('');
const hoje = () => new Date().toISOString();

/* ---------- sessão assinada (HMAC) ---------- */
const b64 = s => Buffer.from(s).toString('base64url');
function assinar(dados) {
  const corpo = b64(JSON.stringify({ ...dados, exp: Date.now() + 30 * 24 * 3600 * 1000 }));
  const sig = crypto.createHmac('sha256', env('SESSION_SECRET')).update(corpo).digest('base64url');
  return `${corpo}.${sig}`;
}
function lerSessao(token) {
  if (!token || !env('SESSION_SECRET')) return null;
  const [corpo, sig] = String(token).split('.');
  if (!corpo || !sig) return null;
  const esperado = crypto.createHmac('sha256', env('SESSION_SECRET')).update(corpo).digest('base64url');
  if (sig.length !== esperado.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(esperado))) return null;
  const d = JSON.parse(Buffer.from(corpo, 'base64url').toString());
  return d.exp > Date.now() ? d : null;
}

/* ---------- login Google ---------- */
async function verificarGoogle(credential) {
  const r = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(credential));
  if (!r.ok) throw new Error('Login Google inválido');
  const t = await r.json();
  if (t.aud !== env('GOOGLE_CLIENT_ID')) throw new Error('Client ID não confere');
  if (String(t.email_verified) !== 'true') throw new Error('E-mail Google não verificado');
  return { email: t.email.toLowerCase(), nome: t.name || t.email, foto: t.picture || '', googleId: t.sub };
}

async function acharAluno(email) {
  const q = await notion(`/databases/${idNotion('TOEFL_ALUNOS_DB')}/query`, 'POST', { filter: { property: 'E-mail', email: { equals: email } }, page_size: 1 });
  return q.results[0] || null;
}

async function login(body) {
  if (!env('SESSION_SECRET')) throw new Error('Variável SESSION_SECRET vazia na Vercel');
  const g = await verificarGoogle(body.credential);
  let pg = await acharAluno(g.email);
  if (!pg) {
    pg = await notion('/pages', 'POST', {
      parent: { database_id: idNotion('TOEFL_ALUNOS_DB') },
      icon: { type: 'emoji', emoji: '🎓' },
      properties: {
        'Aluno': { title: rich(g.nome) },
        'E-mail': { email: g.email },
        'Foto': { url: g.foto || null },
        'Google ID': { rich_text: rich(g.googleId) },
        'Status': { select: { name: env('ACESSO_RESTRITO') === '1' ? 'Pendente' : 'Ativo' } },
        'Primeiro acesso': { date: { start: hoje() } },
        'Último acesso': { date: { start: hoje() } },
        'Acessos': { number: 1 },
      },
    });
  } else {
    const extra = {};
    if (!(pg.properties['Primeiro acesso'] && pg.properties['Primeiro acesso'].date)) extra['Primeiro acesso'] = { date: { start: hoje() } };
    if (!plain(pg.properties['Google ID'])) extra['Google ID'] = { rich_text: rich(g.googleId) };
    await notion(`/pages/${pg.id}`, 'PATCH', { properties: {
      ...extra,
      'Último acesso': { date: { start: hoje() } },
      'Acessos': { number: ((pg.properties['Acessos'] || {}).number || 0) + 1 },
      'Foto': { url: g.foto || null },
    } });
  }
  const status = (pg.properties['Status'] && pg.properties['Status'].select && pg.properties['Status'].select.name) || 'Ativo';
  if (status === 'Bloqueado' || status === 'Pendente') {
    return { bloqueado: true, status, nome: g.nome };
  }
  const nome = plain(pg.properties['Aluno']) || g.nome;
  const professora = !!(pg.properties['Professora'] && pg.properties['Professora'].checkbox);
  return { token: assinar({ email: g.email, alunoId: pg.id, nome, professora }), nome, email: g.email, foto: g.foto, professora };
}

/* ---------- gravar resultado ---------- */
const bloco = (type, t) => ({ object: 'block', type, [type]: { rich_text: rich(t) } });
function paragrafos(texto) {
  const s = String(texto || ''); const out = [];
  for (let i = 0; i < s.length; i += 1900) out.push(bloco('paragraph', s.slice(i, i + 1900)));
  return out.length ? out : [bloco('paragraph', '(em branco)')];
}

async function enviar(body, sessao) {
  const { simulado, simId, modo, geral, duracaoMin, secoes = {} } = body;
  if (!simulado) throw new Error('Missing fields');
  await garantirEsquema();
  const tipo = modo === 'completo' ? 'Completo' : (NOMES[Object.keys(secoes)[0]] || 'Completo');
  const num = v => (v == null || v === '' ? null : Number(v));
  const R = secoes.reading, L = secoes.listening, W = secoes.writing, S = secoes.speaking;
  const obj = Object.values(secoes).filter(s => s.total);
  const ac = obj.reduce((a, s) => a + s.acertos, 0), tot = obj.reduce((a, s) => a + s.total, 0);
  const pt = {}; Object.values(secoes).forEach(s => Object.entries(s.porTipo || {}).forEach(([k, v]) => { pt[k] = pt[k] || { a: 0, t: 0 }; pt[k].a += v.a; pt[k].t += v.t; }));
  const fracos = Object.entries(pt).filter(([, v]) => v.t && v.a / v.t < 0.6).map(([k]) => k);
  const mod2 = s => (s && s.caminho && s.caminho !== 'base') ? { select: { name: s.caminho === 'dificil' ? 'Difícil' : 'Fácil' } } : { select: null };
  const palavras = n => { const t = W && (W.textos || []).find(x => x.nome === n); return t ? t.palavras : null; };
  const links = S ? (S.gravacoes || []).map(g => g.url).filter(Boolean) : [];
  const qtdGrav = S ? (body.qtdGravacoes ?? (S.gravacoes || []).length) : 0;
  const simulado_ = modo === 'completo';
  const temWriting = !!(W && (W.textos || []).length);
  const correcaoInicial = (simulado_ && qtdGrav) || temWriting ? 'Aguardando correção' : (qtdGrav ? 'Prática (sem nota)' : 'Só objetivas');
  const build = W && W.porTipo && W.porTipo['Build a Sentence'];

  const children = [];
  for (const [k, s] of Object.entries(secoes)) {
    children.push(bloco('heading_2', `${NOMES[k]} — ${s.titulo}` + (s.banda != null ? ` · banda ${s.banda}` : '')));
    if (s.caminho && s.caminho !== 'base') children.push(bloco('bulleted_list_item', `Módulo 2: ${s.caminho === 'dificil' ? 'difícil' : 'fácil'}`));
    Object.entries(s.porTipo || {}).forEach(([n, v]) => children.push(bloco('bulleted_list_item', `${n}: ${v.a}/${v.t}`)));
    if ((s.erros || []).length) { children.push(bloco('heading_3', 'Erros')); s.erros.slice(0, 30).forEach(e => children.push(bloco('bulleted_list_item', e))); }
    (s.textos || []).forEach(t => { children.push(bloco('heading_3', `${t.nome} (${t.palavras} palavras)`)); children.push(bloco('quote', 'Prompt: ' + t.prompt)); children.push(...paragrafos(t.texto)); });
  }
  if (qtdGrav) children.push(bloco('heading_2', simulado_ ? '🎙️ Gravações do Speaking (para avaliação)' : '🎙️ Gravações do Speaking (prática)'));

  const criada = await notion('/pages', 'POST', {
    parent: { database_id: idNotion('TOEFL_RESULTADOS_DB') },
    properties: {
      'Resultado': { title: rich(`${sessao.nome} · ${simulado}`) },
      'Aluno': { relation: [{ id: sessao.alunoId }] },
      'E-mail': { email: sessao.email },
      'Simulado': { rich_text: rich(simulado) },
      'ID simulado': { rich_text: rich(simId || '') },
      'Tipo': { select: { name: tipo } },
      'Data': { date: { start: hoje() } },
      'Reading': { number: num(R && R.banda) },
      'Listening': { number: num(L && L.banda) },
      'Geral estimado': { number: modo === 'completo' ? num(geral) : null },
      'Módulo 2 Reading': mod2(R),
      'Módulo 2 Listening': mod2(L),
      'Acertos': { number: tot ? ac : null },
      'Total objetivas': { number: tot || null },
      '% Objetivas': { number: tot ? Math.round(ac / tot * 1000) / 1000 : null },
      'Pontos fracos': { multi_select: fracos.slice(0, 10).map(name => ({ name })) },
      'Palavras e-mail': { number: palavras('Write an Email') },
      'Palavras discussão': { number: palavras('Write for an Academic Discussion') },
      'Gravações': { url: links[0] || null },
      'Gravações (qtd)': { number: qtdGrav || null },
      'Modo': { select: { name: simulado_ ? 'Simulado' : 'Atividade' } },
      'Build a Sentence': { number: build ? build.a : null },
      'Duração (min)': { number: num(duracaoMin) },
      'Correção': { select: { name: correcaoInicial } },
      'Detalhes': { rich_text: rich(JSON.stringify(pt)) },
    },
    children: children.slice(0, 100),
  });
  return { ok: true, pageId: criada.id };
}

/* ---------- garante as colunas novas na base de resultados (roda uma vez por instância) ---------- */
let esquemaOk = null;
function garantirEsquema() {
  if (!esquemaOk) esquemaOk = (async () => {
    const dbId = idNotion('TOEFL_RESULTADOS_DB');
    const db = await notion(`/databases/${dbId}`);
    const tem = n => !!(db.properties && db.properties[n]);
    const novas = {};
    const numero = { number: { format: 'number' } };
    if (!tem('Modo')) novas['Modo'] = { select: { options: [{ name: 'Simulado', color: 'orange' }, { name: 'Atividade', color: 'blue' }] } };
    ['Gravações (qtd)', 'Build a Sentence', 'E-mail (0–5)', 'Discussão (0–5)', 'L&R média (0–5)', 'Interview média (0–5)'].forEach(n => { if (!tem(n)) novas[n] = numero; });
    if (Object.keys(novas).length) await notion(`/databases/${dbId}`, 'PATCH', { properties: novas });
    const formulas = {};
    if (!tem('CEFR')) formulas['CEFR'] = { formula: { expression: 'if(empty(prop("Nota final")), "", if(prop("Nota final") >= 6, "C2", if(prop("Nota final") >= 5, "C1", if(prop("Nota final") >= 4, "B2", if(prop("Nota final") >= 3, "B1", if(prop("Nota final") >= 2, "A2", "A1"))))))' } };
    if (!tem('Total 0–120 (comparável)')) formulas['Total 0–120 (comparável)'] = { formula: { expression: 'if(prop("Tipo") != "Completo" or empty(prop("Writing")) or empty(prop("Speaking")), toNumber(""), if(prop("Nota final") >= 6, 117, if(prop("Nota final") >= 5.5, 110, if(prop("Nota final") >= 5, 101, if(prop("Nota final") >= 4.5, 90, if(prop("Nota final") >= 4, 79, if(prop("Nota final") >= 3.5, 65, if(prop("Nota final") >= 3, 51, if(prop("Nota final") >= 2.5, 39, if(prop("Nota final") >= 2, 29, if(prop("Nota final") >= 1.5, 18, 6)))))))))))' } };
    for (const [n, def] of Object.entries(formulas)) { try { await notion(`/databases/${dbId}`, 'PATCH', { properties: { [n]: def } }); } catch {} }
    return true;
  })().catch(e => { esquemaOk = null; throw e; });
  return esquemaOk;
}

/* ---------- histórico do aluno ---------- */
async function historico(sessao) {
  const q = await notion(`/databases/${idNotion('TOEFL_RESULTADOS_DB')}/query`, 'POST', {
    filter: { property: 'E-mail', email: { equals: sessao.email } },
    sorts: [{ property: 'Data', direction: 'descending' }], page_size: 100,
  });
  return q.results.map(p => {
    const pr = p.properties; const n = k => (pr[k] && pr[k].number != null ? pr[k].number : null);
    let porTipo = {}; try { porTipo = JSON.parse(plain(pr['Detalhes']) || '{}'); } catch {}
    const d = pr['Data'] && pr['Data'].date ? pr['Data'].date.start : null;
    return {
      quando: d ? Date.parse(d) : 0, data: d ? new Date(d).toLocaleDateString('pt-BR', { timeZone: 'America/Fortaleza' }) : '',
      simulado: plain(pr['Simulado']), simId: plain(pr['ID simulado']),
      modo: pr['Tipo'] && pr['Tipo'].select && pr['Tipo'].select.name === 'Completo' ? 'completo' : 'habilidade',
      gravacoes: n('Gravações (qtd)') || 0,
      cefr: pr['CEFR'] && pr['CEFR'].formula ? pr['CEFR'].formula.string || '' : '',
      reading: n('Reading'), listening: n('Listening'), writing: n('Writing'), speaking: n('Speaking'),
      geralParcial: n('Geral estimado'), porTipo,
      correcao: pr['Correção'] && pr['Correção'].select ? pr['Correção'].select.name : '',
      id: p.id,
      feedback: plain(pr['Feedback geral'] || pr['Feedback']),
      feedbackWriting: plain(pr['Feedback Writing']),
      feedbackSpeaking: plain(pr['Feedback Speaking']),
      editado: p.last_edited_time,
      notaFinal: pr['Nota final'] && pr['Nota final'].formula && typeof pr['Nota final'].formula.number === 'number' ? pr['Nota final'].formula.number : null,
    };
  });
}

/* ---------- leitura dos blocos de um resultado ---------- */
async function todosBlocos(id) {
  const out = []; let cursor;
  for (let i = 0; i < 6; i++) {
    const q = await notion(`/blocks/${id}/children?page_size=100${cursor ? '&start_cursor=' + cursor : ''}`);
    out.push(...(q.results || []));
    if (!q.has_more) break; cursor = q.next_cursor;
  }
  return out;
}
const txtBloco = b => ((b[b.type] && b[b.type].rich_text) || []).map(t => t.plain_text).join('');
// Gravações salvas como: heading_3 "🎙️ 3 · Listen and Repeat" → paragraph "Prompt: ..." → audio/file → quote "Transcrição: ..." → paragraph "Pronúncia ..."
function lerGravacoes(blocos) {
  const grav = []; let g = null;
  for (const b of blocos) {
    if (b.type === 'heading_3' && /^🎙️\s*\d+/.test(txtBloco(b))) {
      const t = txtBloco(b); const m = t.match(/^🎙️\s*(\d+)\s*·\s*(.+)$/);
      g = { n: m ? +m[1] : grav.length + 1, tipo: m && /Interview/i.test(m[2]) ? 'entrevista' : 'repetir', titulo: m ? m[2] : t, prompt: '', url: null, transcricao: '', pronuncia: '' };
      grav.push(g); continue;
    }
    if (!g) continue;
    if (b.type === 'heading_2' || b.type === 'heading_3') { g = null; continue; }
    if (b.type === 'paragraph' && /^Prompt:/.test(txtBloco(b))) g.prompt = txtBloco(b).replace(/^Prompt:\s*/, '');
    else if (b.type === 'paragraph' && /^Pronúncia/.test(txtBloco(b))) g.pronuncia = txtBloco(b);
    else if (b.type === 'quote') g.transcricao = txtBloco(b).replace(/^Transcrição:\s*/, '');
    else if (b.type === 'audio' || b.type === 'file') { const f = b[b.type]; g.url = f && (f.file ? f.file.url : f.external ? f.external.url : null); }
  }
  return grav.sort((x, y) => x.n - y.n);
}
async function donoDe(id, sessao) {
  const pg = await notion(`/pages/${id}`);
  const dono = pg.properties && pg.properties['E-mail'] && pg.properties['E-mail'].email;
  if (!sessao.professora && (!dono || dono.toLowerCase() !== sessao.email)) throw new Error('Este resultado não é seu');
  return pg;
}
const idLimpo = v => { const id = String(v || '').replace(/-/g, ''); if (!/^[0-9a-f]{32}$/i.test(id)) throw new Error('Resultado inválido'); return id; };

/* ---------- detalhe de um resultado: textos e gravações do próprio aluno ---------- */
async function detalhe(body, sessao) {
  const id = idLimpo(body.id);
  await donoDe(id, sessao);
  const blocos = await todosBlocos(id);
  const textos = []; let atual = null;
  for (const b of blocos) {
    if (b.type === 'heading_2') { atual = null; continue; }
    if (b.type === 'heading_3') {
      const t = txtBloco(b);
      atual = /^(Write an Email|Write for an Academic Discussion)/.test(t) ? { titulo: t, prompt: '', texto: '' } : null;
      if (atual) textos.push(atual);
      continue;
    }
    if (atual && b.type === 'quote') atual.prompt = txtBloco(b).replace(/^Prompt:\s*/, '');
    else if (atual && b.type === 'paragraph') atual.texto += (atual.texto ? '\n' : '') + txtBloco(b);
  }
  return { textos, gravacoes: lerGravacoes(blocos).map(g => ({ titulo: g.titulo, tipo: g.tipo, prompt: g.prompt, url: g.url, transcricao: g.transcricao })) };
}

/* ---------- Painel da professora ---------- */
const linkNotion = id => 'https://www.notion.so/' + String(id).replace(/-/g, '');
async function painel() {
  try { await garantirEsquema(); } catch {}
  const [al, rs] = await Promise.all([
    notion(`/databases/${idNotion('TOEFL_ALUNOS_DB')}/query`, 'POST', { page_size: 100, sorts: [{ property: 'Último acesso', direction: 'descending' }] }),
    notion(`/databases/${idNotion('TOEFL_RESULTADOS_DB')}/query`, 'POST', { page_size: 40, sorts: [{ property: 'Data', direction: 'descending' }] }),
  ]);
  const sel = (p, k) => p.properties[k] && p.properties[k].select ? p.properties[k].select.name : '';
  const num = (p, k) => p.properties[k] && p.properties[k].number != null ? p.properties[k].number : null;
  const data = (p, k) => p.properties[k] && p.properties[k].date ? p.properties[k].date.start : null;
  const alunos = al.results.map(p => ({ nome: plain(p.properties['Aluno']), email: p.properties['E-mail'] && p.properties['E-mail'].email, status: sel(p, 'Status'), turma: sel(p, 'Turma'), meta: num(p, 'Meta (banda)'), ultimo: data(p, 'Último acesso'), url: linkNotion(p.id) }));
  const nomePorId = Object.fromEntries(al.results.map(p => [p.id, plain(p.properties['Aluno'])]));
  const resultados = rs.results.map(p => {
    const rel = p.properties['Aluno'] && p.properties['Aluno'].relation || [];
    const nf = p.properties['Nota final'] && p.properties['Nota final'].formula;
    return { aluno: rel[0] ? (nomePorId[rel[0].id] || '') : plain(p.properties['Resultado']).split(' · ')[0], simulado: plain(p.properties['Simulado']), tipo: sel(p, 'Tipo'), data: data(p, 'Data'), correcao: sel(p, 'Correção'), nota: nf && typeof nf.number === 'number' ? nf.number : null, url: linkNotion(p.id) };
  });
  return {
    alunos, resultados,
    links: { alunos: linkNotion(idNotion('TOEFL_ALUNOS_DB')), resultados: linkNotion(idNotion('TOEFL_RESULTADOS_DB')) },
  };
}
async function cadastrar(body) {
  const nome = String(body.nome || '').trim(), email = String(body.email || '').trim().toLowerCase();
  if (!nome || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('Preencha nome e um e-mail válido');
  if (await acharAluno(email)) throw new Error('Esse e-mail já está cadastrado');
  const props = {
    'Aluno': { title: rich(nome) }, 'E-mail': { email },
    'Status': { select: { name: 'Ativo' } }, 'Acessos': { number: 0 },
  };
  if (body.turma) props['Turma'] = { select: { name: body.turma === 'Grupo' ? 'Grupo' : 'Particular' } };
  if (body.meta) props['Meta (banda)'] = { number: Number(body.meta) };
  if (body.dataProva) props['Data da prova'] = { date: { start: String(body.dataProva).slice(0, 10) } };
  const pg = await notion('/pages', 'POST', { parent: { database_id: idNotion('TOEFL_ALUNOS_DB') }, icon: { type: 'emoji', emoji: '🎓' }, properties: props });
  return { ok: true, url: linkNotion(pg.id) };
}

/* ---------- perfil do aluno (meta e data da prova que a Denise preenche) ---------- */
async function perfilAluno(sessao) {
  try {
    const pg = await notion(`/pages/${sessao.alunoId}`);
    const pr = pg.properties || {};
    return {
      meta: pr['Meta (banda)'] && pr['Meta (banda)'].number != null ? pr['Meta (banda)'].number : null,
      dataProva: pr['Data da prova'] && pr['Data da prova'].date ? pr['Data da prova'].date.start : null,
    };
  } catch { return { meta: null, dataProva: null }; }
}

/* ---------- setup: cria as duas bases ---------- */
const sel = (nomes) => ({ select: { options: nomes.map(([name, color]) => ({ name, color })) } });
async function setup() {
  const parent = { type: 'page_id', page_id: idNotion('NOTION_PARENT_PAGE') };
  const alunos = await notion('/databases', 'POST', {
    parent, icon: { type: 'emoji', emoji: '🎓' },
    title: rich('TOEFL Alunos'),
    description: rich('Alunos da Plataforma TOEFL · cadastro automático pelo login Google'),
    properties: {
      'Aluno': { title: {} },
      'E-mail': { email: {} },
      'Status': sel([['Ativo', 'green'], ['Pendente', 'yellow'], ['Bloqueado', 'red']]),
      'Turma': sel([['Particular', 'purple'], ['Grupo', 'blue']]),
      'Meta (banda)': { number: { format: 'number' } },
      'Data da prova': { date: {} },
      'Primeiro acesso': { date: {} },
      'Último acesso': { date: {} },
      'Acessos': { number: { format: 'number' } },
      'Foto': { url: {} },
      'Google ID': { rich_text: {} },
      'Observações': { rich_text: {} },
    },
  });

  const resultados = await notion('/databases', 'POST', {
    parent, icon: { type: 'emoji', emoji: '📊' },
    title: rich('TOEFL Resultados'),
    description: rich('Um registro por simulado feito na Plataforma TOEFL'),
    properties: {
      'Resultado': { title: {} },
      'Aluno': { relation: { database_id: alunos.id, type: 'dual_property', dual_property: {} } },
      'E-mail': { email: {} },
      'Simulado': { rich_text: {} },
      'ID simulado': { rich_text: {} },
      'Tipo': sel([['Completo', 'orange'], ['Reading', 'blue'], ['Listening', 'purple'], ['Writing', 'green'], ['Speaking', 'pink']]),
      'Data': { date: {} },
      'Reading': { number: { format: 'number' } },
      'Listening': { number: { format: 'number' } },
      'Writing': { number: { format: 'number' } },
      'Speaking': { number: { format: 'number' } },
      'Geral estimado': { number: { format: 'number' } },
      'Módulo 2 Reading': sel([['Difícil', 'green'], ['Fácil', 'yellow']]),
      'Módulo 2 Listening': sel([['Difícil', 'green'], ['Fácil', 'yellow']]),
      'Acertos': { number: { format: 'number' } },
      'Total objetivas': { number: { format: 'number' } },
      '% Objetivas': { number: { format: 'percent' } },
      'Pontos fracos': { multi_select: { options: [] } },
      'Palavras e-mail': { number: { format: 'number' } },
      'Palavras discussão': { number: { format: 'number' } },
      'Gravações': { url: {} },
      'Duração (min)': { number: { format: 'number' } },
      'Correção': sel([['Aguardando correção', 'yellow'], ['Corrigido', 'green'], ['Só objetivas', 'gray']]),
      'Feedback geral': { rich_text: {} },
      'Feedback Writing': { rich_text: {} },
      'Feedback Speaking': { rich_text: {} },
      'Detalhes': { rich_text: {} },
    },
  });

  const avisos = [];
  // Nota geral final: média das seções preenchidas (Writing e Speaking entram quando você corrige), arredondada a 0,5.
  try {
    await notion(`/databases/${resultados.id}`, 'PATCH', { properties: { 'Nota final': { formula: { expression:
      'let(v, [prop("Reading"), prop("Listening"), prop("Writing"), prop("Speaking")].filter(!empty(current)), if(empty(v), "", format(round(v.sum() / v.length() * 2) / 2)))' } } } });
  } catch (e) { avisos.push('Fórmula "Nota final" não criada: ' + e.message); }

  // Na base de alunos: renomeia a relação e cria os resumos.
  try {
    const a = await notion(`/databases/${alunos.id}`);
    const rel = Object.entries(a.properties).find(([, p]) => p.type === 'relation');
    if (rel) {
      await notion(`/databases/${alunos.id}`, 'PATCH', { properties: { [rel[0]]: { name: 'Resultados' } } });
      const roll = (prop, fn) => ({ rollup: { relation_property_name: 'Resultados', rollup_property_name: prop, function: fn } });
      await notion(`/databases/${alunos.id}`, 'PATCH', { properties: {
        'Simulados feitos': roll('Resultado', 'count'),
        'Melhor geral': roll('Geral estimado', 'max'),
        'Melhor Reading': roll('Reading', 'max'),
        'Melhor Listening': roll('Listening', 'max'),
        'Último simulado': roll('Data', 'latest_date'),
        'Para corrigir': roll('Correção', 'count_per_group'),
      } });
    }
  } catch (e) { avisos.push('Resumos na base de alunos: ' + e.message); }

  return { TOEFL_ALUNOS_DB: alunos.id, TOEFL_RESULTADOS_DB: resultados.id, alunos: alunos.url, resultados: resultados.url, avisos };
}


/* =====================================================================
   CORREÇÃO AUTOMÁTICA (OpenAI): Writing e Speaking
   Variáveis: OPENAI_API_KEY (obrigatória), OPENAI_MODEL (padrão gpt-4o-mini),
              OPENAI_TRANSCRIBE_MODEL (padrão whisper-1)
   ===================================================================== */
// Voz natural para Listening e Speaking (OpenAI TTS). Variável opcional: OPENAI_TTS_MODEL (padrão tts-1).
const VOZES = ['alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer'];
async function gerarVoz(body) {
  if (!env('OPENAI_API_KEY')) throw new Error('Vozes de IA desligadas (falta OPENAI_API_KEY)');
  const texto = String(body.texto || '').trim();
  if (!texto || texto.length > 2500) throw new Error('Texto inválido para áudio');
  const voz = VOZES.includes(body.voz) ? body.voz : 'nova';
  const r = await fetch('https://api.openai.com/v1/audio/speech', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env('OPENAI_API_KEY')}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: env('OPENAI_TTS_MODEL') || 'tts-1', voice: voz, input: texto, response_format: 'mp3', speed: 0.95 }),
  });
  if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error('Voz: ' + ((j.error && j.error.message) || r.status)); }
  return Buffer.from(await r.arrayBuffer());
}

async function transcrever(body) {
  if (!env('OPENAI_API_KEY')) throw new Error('Correção automática desligada (falta OPENAI_API_KEY)');
  const buf = Buffer.from(String(body.audio || ''), 'base64');
  if (!buf.length) return { texto: '' };
  if (buf.length > 3 * 1024 * 1024) throw new Error('Gravação grande demais');
  const mime = String(body.mime || 'audio/webm').split(';')[0];
  const ext = mime.includes('mp4') ? 'mp4' : mime.includes('ogg') ? 'ogg' : mime.includes('mpeg') ? 'mp3' : mime.includes('wav') ? 'wav' : 'webm';
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: mime }), 'resposta.' + ext);
  fd.append('model', env('OPENAI_TRANSCRIBE_MODEL') || 'whisper-1');
  fd.append('language', 'en');
  const r = await fetch('https://api.openai.com/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: `Bearer ${env('OPENAI_API_KEY')}` }, body: fd });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Transcrição: ' + ((j.error && j.error.message) || r.status));
  return { texto: (j.text || '').trim() };
}

/* ---------- Avaliação de pronúncia (Azure AI Speech) ----------
   Variáveis: AZURE_SPEECH_KEY e AZURE_SPEECH_REGION (ex.: brazilsouth, eastus) */
async function avaliarPronuncia(body) {
  const chave = env('AZURE_SPEECH_KEY'), regiao = env('AZURE_SPEECH_REGION');
  if (!chave || !regiao) throw new Error('Avaliação de pronúncia desligada (faltam AZURE_SPEECH_KEY e AZURE_SPEECH_REGION)');
  const buf = Buffer.from(String(body.audio || ''), 'base64');
  if (buf.length < 1000) return { vazio: true };
  if (buf.length > 3 * 1024 * 1024) throw new Error('Gravação grande demais');
  const referencia = cut(String(body.referencia || '').trim(), 1000);
  const roteiro = body.modo === 'repetir';
  const params = {
    ReferenceText: referencia, GradingSystem: 'HundredMark', Granularity: 'Phoneme', Dimension: 'Comprehensive',
    EnableMiscue: roteiro && !!referencia, EnableProsodyAssessment: true,
  };
  const url = `https://${regiao}.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=en-US&format=detailed`;
  const r = await fetch(url, {
    method: 'POST',
    headers: {
      'Ocp-Apim-Subscription-Key': chave,
      'Content-Type': 'audio/wav; codecs=audio/pcm; samplerate=16000',
      'Accept': 'application/json',
      'Pronunciation-Assessment': Buffer.from(JSON.stringify(params)).toString('base64'),
    },
    body: buf,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Pronúncia: ' + (j.error && j.error.message || j.Message || r.status));
  if (j.RecognitionStatus && j.RecognitionStatus !== 'Success') return { vazio: true, status: j.RecognitionStatus };
  const n = (j.NBest || [])[0] || {};
  const pa = n.PronunciationAssessment || n;
  const nota = k => typeof pa[k] === 'number' ? Math.round(pa[k]) : null;
  const palavras = (n.Words || []).map(w => {
    const wa = w.PronunciationAssessment || w;
    return { palavra: w.Word, nota: typeof wa.AccuracyScore === 'number' ? Math.round(wa.AccuracyScore) : null, erro: wa.ErrorType || 'None' };
  });
  return {
    ouvido: j.DisplayText || n.Display || '',
    pronuncia: nota('PronScore'), precisao: nota('AccuracyScore'), fluencia: nota('FluencyScore'),
    completude: nota('CompletenessScore'), entonacao: nota('ProsodyScore'),
    palavras: palavras.slice(0, 120),
  };
}
const bandaPronuncia = p => p >= 92 ? 6 : p >= 86 ? 5.5 : p >= 80 ? 5 : p >= 74 ? 4.5 : p >= 67 ? 4 : p >= 60 ? 3.5 : p >= 52 ? 3 : p >= 44 ? 2.5 : p >= 36 ? 2 : p >= 25 ? 1.5 : 1;
const ERRO_PT = { Mispronunciation: 'pronúncia', Omission: 'pulou', Insertion: 'a mais', UnexpectedBreak: 'pausa inesperada', MissingBreak: 'faltou pausa', Monotone: 'monótona' };

/* =====================================================================
   PONTUAÇÃO NO PADRÃO TOEFL iBT 2026
   - Writing e Speaking: cada tarefa recebe 0–5 (guias oficiais da ETS); Build a Sentence = certo/errado.
   - Cada seção vira uma banda de 1 a 6 (passos de 0,5). O total é a média das 4 seções, arredondada a 0,5.
   - A conversão nota → banda é uma aproximação da EWD (a ETS não publica a tabela).
   ===================================================================== */
const meia = v => Math.min(6, Math.max(1, Math.round(v * 2) / 2));
const bandaDePct = p => meia(1 + 5 * Math.max(0, Math.min(1, p)));
function bandaWriting(build, email, discussao) {
  const partes = [];
  if (build && build.t) partes.push([build.a / build.t, 0.3]);
  if (email != null) partes.push([email / 5, 0.35]);
  if (discussao != null) partes.push([discussao / 5, 0.35]);
  if (!partes.length) return null;
  const peso = partes.reduce((s, x) => s + x[1], 0);
  return bandaDePct(partes.reduce((s, x) => s + x[0] * x[1], 0) / peso);
}
function bandaSpeaking(lr, ent) {
  const m = v => v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
  const a = m(lr), b = m(ent);
  if (a == null && b == null) return { banda: null, lr: a, ent: b };
  const pct = a != null && b != null ? (a / 5) * 0.4 + (b / 5) * 0.6 : ((a ?? b) / 5);
  return { banda: bandaDePct(pct), lr: a, ent: b };
}

const RUBRICA = `Você é uma avaliadora certificada do TOEFL iBT (formato de janeiro de 2026). Avalie cada texto com uma nota INTEIRA de 0 a 5, seguindo os guias oficiais da ETS:
WRITE AN EMAIL
5 = totalmente bem-sucedido: claro e eficaz, conteúdo bem desenvolvido, cordialidade e registro adequados do começo ao fim, vocabulário preciso e idiomático, sintaxe variada, quase sem erros além de deslizes típicos de texto cronometrado.
4 = em geral bem-sucedido e fácil de acompanhar: desenvolvimento adequado, convenções sociais em geral adequadas, bom vocabulário e sintaxe, poucos erros.
3 = cumpre a tarefa em geral, mas a linguagem às vezes atrapalha o sentido: desenvolvimento parcial, erros perceptíveis de gramática, forma das palavras ou linguagem idiomática/social.
2 = em grande parte malsucedido: tenta a tarefa, desenvolvimento limitado ou irrelevante, linguagem estreita, erros que se acumulam.
1 = malsucedido: mensagem difícil de seguir, frases curtas e desconexas, erros graves e frequentes.
0 = em branco, fora do tema, não está em inglês, copiado do enunciado ou teclas aleatórias.
Verifique se o e-mail cumpre CADA um dos pontos pedidos; ponto ignorado limita a nota a 3.
WRITE FOR AN ACADEMIC DISCUSSION
5 = contribuição relevante e clara, explicações ou exemplos bem elaborados, vocabulário preciso e idiomático, estruturas variadas, quase sem erros.
4 = contribuição relevante e fácil de entender, elaboração adequada, estruturas variadas, poucos erros.
3 = em geral relevante e compreensível; detalhes ou exemplos faltando ou pouco claros, pouca variedade estrutural, erros perceptíveis.
2 = tenta contribuir mas é pouco desenvolvido ou só parcialmente relevante; estruturas limitadas, erros que obscurecem ideias.
1 = ideias difíceis de seguir, só palavras e frases soltas, repertório muito limitado, erros graves, linguagem copiada.
0 = em branco, fora do tema, não está em inglês, copiado ou aleatório.
Textos com menos de 60 palavras raramente passam de 3.
Escreva os comentários em português do Brasil, em tom acolhedor e direto, como uma professora falando com um aluno brasileiro. Corrija só erros reais de inglês.`;

async function avaliarWritingIA(textos) {
  const formato = `Responda SOMENTE com JSON neste formato:
{"textos":[{"tipo":"(igual ao recebido)","nota":4,"comentario":"2 a 3 frases explicando a nota","correcoes":[{"original":"trecho errado","correto":"forma correta","explicacao":"curta"}]}],
 "dica_writing":"1 frase com a principal coisa a melhorar"}
Máximo de 5 correções por texto. Mantenha a ordem dos itens recebidos.`;
  const r = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env('OPENAI_API_KEY')}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: env('OPENAI_MODEL') || 'gpt-4o-mini', temperature: 0.2, response_format: { type: 'json_object' },
      messages: [{ role: 'system', content: RUBRICA + '\n\n' + formato }, { role: 'user', content: JSON.stringify({ textos: textos.map(t => ({ tipo: t.nome, enunciado: t.prompt, resposta: t.texto })) }) }],
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Correção: ' + ((j.error && j.error.message) || r.status));
  return JSON.parse(j.choices[0].message.content);
}

/* ---------- Vocabulary: confere a frase que o aluno criou ---------- */
async function vocab(body) {
  if (!env('OPENAI_API_KEY')) throw new Error('IA desligada');
  const texto = String(body.texto || '').slice(0, 600);
  if (!texto.trim()) throw new Error('Frase vazia');
  const r = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env('OPENAI_API_KEY')}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: env('OPENAI_MODEL') || 'gpt-4o-mini', temperature: 0.2, response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: 'Você é professora de inglês de alunos brasileiros (nível B1–B2). O aluno escreveu uma frase usando uma palavra ou expressão nova. Diga se a palavra foi usada corretamente e com naturalidade, e aponte erros de inglês importantes. Responda SOMENTE com JSON: {"ok":true|false,"comentario":"1 a 2 frases em português, acolhedoras e diretas","sugestao":"a frase do aluno corrigida ou mais natural, em inglês (vazio se já estiver ótima)"}. "ok" é true só se a palavra/expressão estiver usada corretamente.' },
        { role: 'user', content: JSON.stringify({ palavra: String(body.palavra || ''), significado: String(body.definicao || ''), frase_do_aluno: texto }) },
      ],
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('IA: ' + ((j.error && j.error.message) || r.status));
  const o = JSON.parse(j.choices[0].message.content);
  return { ok: !!o.ok, comentario: String(o.comentario || ''), sugestao: String(o.sugestao || '') };
}

/* ---------- Writing: correção automática (0–5 por tarefa) ---------- */
async function corrigir(body, sessao) {
  if (!env('OPENAI_API_KEY')) throw new Error('Correção automática desligada (falta OPENAI_API_KEY)');
  const id = idLimpo(body.pageId);
  await donoDe(id, sessao);
  const textos = (body.textos || []).slice(0, 4).map(t => ({ nome: cut(t.nome, 80), prompt: cut(t.prompt, 1500), texto: cut(t.texto, 6000), palavras: (String(t.texto || '').match(/\S+/g) || []).length }));
  const build = body.build && body.build.t ? { a: +body.build.a || 0, t: +body.build.t } : null;
  if (!textos.length && !build) return { writing: null, textos: [] };
  const vazios = textos.filter(t => t.palavras < 3);
  const paraIA = textos.filter(t => t.palavras >= 3);
  const ia = paraIA.length ? await avaliarWritingIA(paraIA) : { textos: [] };
  const tIA = textos.map(t => {
    if (vazios.includes(t)) return { ...t, nota: 0, comentario: 'Resposta em branco ou curta demais para ser avaliada.', correcoes: [] };
    const r = (ia.textos || [])[paraIA.indexOf(t)] || {};
    return { ...t, nota: Math.max(0, Math.min(5, Math.round(+r.nota || 0))), comentario: r.comentario || '', correcoes: (r.correcoes || []).slice(0, 5) };
  });
  const email = tIA.find(t => /Email/i.test(t.nome)), disc = tIA.find(t => /Discussion/i.test(t.nome));
  const writing = bandaWriting(build, email ? email.nota : null, disc ? disc.nota : null);

  const fbW = ['🤖 Correção automática (guia oficial 0–5)',
    build ? `Build a Sentence: ${build.a}/${build.t} corretas.` : '',
    ...tIA.map(t => `${t.nome}: ${t.nota}/5. ${t.comentario}` + (t.correcoes.length ? '\n' + t.correcoes.map(c => `• "${c.original}" → "${c.correto}" (${c.explicacao})`).join('\n') : '')),
    ia.dica_writing ? '👉 ' + ia.dica_writing : ''].filter(Boolean).join('\n\n');
  const props = {
    'Writing': { number: writing },
    'Feedback Writing': { rich_text: rich(fbW) },
    'E-mail (0–5)': { number: email ? email.nota : null },
    'Discussão (0–5)': { number: disc ? disc.nota : null },
    'Correção': { select: { name: body.speakingPendente ? 'Aguardando correção' : 'Corrigido pela IA' } },
  };
  await notion(`/pages/${id}`, 'PATCH', { properties: props });
  const blocos = [bloco('heading_2', '🤖 Correção automática do Writing')];
  if (build) blocos.push(bloco('paragraph', `Build a Sentence: ${build.a}/${build.t}`));
  tIA.forEach(t => { blocos.push(bloco('heading_3', `${t.nome} · ${t.nota}/5`)); blocos.push(bloco('paragraph', t.comentario || '—')); t.correcoes.forEach(c => blocos.push(bloco('bulleted_list_item', `"${c.original}" → "${c.correto}" — ${c.explicacao}`))); });
  blocos.push(bloco('paragraph', `Banda de Writing: ${writing ?? '—'}`));
  try { await notion(`/blocks/${id}/children`, 'PATCH', { children: blocos.slice(0, 100) }); } catch {}
  return { writing, build, textos: tIA, dicaWriting: ia.dica_writing || '' };
}

/* ---------- Speaking: salva cada gravação no Notion (áudio + transcrição) ---------- */
async function enviarArquivoNotion(buf, nome, mime) {
  const up = await notion('/file_uploads', 'POST', { mode: 'single_part', filename: nome, content_type: mime });
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: mime }), nome);
  const r = await fetch(`${NOTION_API}/file_uploads/${up.id}/send`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env('NOTION_TOKEN') || env('REACT_APP_NOTION_TOKEN')}`, 'Notion-Version': '2022-06-28' },
    body: fd,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Upload do áudio: ' + (j.message || r.status));
  return up.id;
}
async function salvarGravacao(body, sessao) {
  const id = idLimpo(body.pageId);
  await donoDe(id, sessao);
  const buf = Buffer.from(String(body.audio || ''), 'base64');
  if (buf.length > 3 * 1024 * 1024) throw new Error('Gravação grande demais');
  const mime = String(body.mime || 'audio/wav').split(';')[0];
  const ext = mime.includes('wav') ? 'wav' : mime.includes('mp4') ? 'm4a' : mime.includes('ogg') ? 'ogg' : 'webm';
  const n = Math.max(1, Math.min(30, +body.n || 1));
  const tipo = body.tipo === 'entrevista' ? 'entrevista' : 'repetir';
  const nomeTipo = tipo === 'entrevista' ? 'Take an Interview' : 'Listen and Repeat';
  const nomeArq = `${String(sessao.nome || 'aluno').replace(/[^\w]+/g, '_')}_${n}.${ext}`;

  let transcricao = '';
  if (buf.length > 1000 && env('OPENAI_API_KEY')) { try { transcricao = (await transcrever({ audio: body.audio, mime })).texto; } catch {} }
  let pron = null;
  if (body.modo === 'completo' && buf.length > 1000 && mime.includes('wav') && env('AZURE_SPEECH_KEY')) {
    const ref = tipo === 'repetir' ? body.prompt : transcricao;
    if (ref) { try { const p = await avaliarPronuncia({ audio: body.audio, referencia: ref, modo: tipo }); if (!p.vazio) pron = p; } catch {} }
  }
  const blocos = [bloco('heading_3', `🎙️ ${n} · ${nomeTipo}`), bloco('paragraph', 'Prompt: ' + cut(body.prompt, 1500))];
  if (buf.length > 1000) {
    const upId = await enviarArquivoNotion(buf, nomeArq, mime);
    const tipoBloco = ['wav', 'm4a', 'ogg'].includes(ext) ? 'audio' : 'file';
    blocos.push({ object: 'block', type: tipoBloco, [tipoBloco]: { type: 'file_upload', file_upload: { id: upId } } });
  } else blocos.push(bloco('paragraph', '(sem áudio: microfone indisponível)'));
  blocos.push(bloco('quote', 'Transcrição: ' + (transcricao || '—')));
  if (pron) {
    const erros = (pron.palavras || []).filter(w => w.erro && w.erro !== 'None').slice(0, 8).map(w => `${w.palavra} (${ERRO_PT[w.erro] || w.erro})`).join(', ');
    blocos.push(bloco('paragraph', `Pronúncia (Azure, apoio para a Denise): ${pron.pronuncia}/100 · precisão ${pron.precisao ?? '—'} · fluência ${pron.fluencia ?? '—'} · entonação ${pron.entonacao ?? '—'}${erros ? ' · ' + erros : ''}`));
  }
  await notion(`/blocks/${id}/children`, 'PATCH', { children: blocos });
  return { ok: true, transcricao };
}

/* ---------- Painel: Speaking aguardando avaliação da Denise ---------- */
async function speakingPendentes() {
  const q = await notion(`/databases/${idNotion('TOEFL_RESULTADOS_DB')}/query`, 'POST', {
    filter: { and: [{ property: 'Correção', select: { equals: 'Aguardando correção' } }, { property: 'Modo', select: { equals: 'Simulado' } }, { property: 'Gravações (qtd)', number: { greater_than: 0 } }] },
    sorts: [{ property: 'Data', direction: 'ascending' }], page_size: 50,
  });
  return { itens: q.results.map(p => ({ id: p.id, titulo: plain(p.properties['Resultado']), simulado: plain(p.properties['Simulado']), data: p.properties['Data'] && p.properties['Data'].date ? p.properties['Data'].date.start : null, url: linkNotion(p.id) })) };
}
async function speakingDe(body, sessao) {
  const id = idLimpo(body.id);
  const pg = await donoDe(id, sessao);
  const grav = lerGravacoes(await todosBlocos(id));
  return { titulo: plain(pg.properties['Resultado']), gravacoes: grav, url: linkNotion(id) };
}
async function avaliarSpeaking(body) {
  const id = idLimpo(body.pageId);
  const notas = (body.notas || []).map(x => ({ tipo: x.tipo === 'entrevista' ? 'entrevista' : 'repetir', nota: Math.max(0, Math.min(5, Math.round(+x.nota))) })).filter(x => !isNaN(x.nota));
  if (!notas.length) throw new Error('Dê pelo menos uma nota');
  const r = bandaSpeaking(notas.filter(x => x.tipo === 'repetir').map(x => x.nota), notas.filter(x => x.tipo === 'entrevista').map(x => x.nota));
  const fmt = v => v == null ? '—' : String(Math.round(v * 10) / 10).replace('.', ',');
  const resumo = `Listen and Repeat: média ${fmt(r.lr)}/5 · Take an Interview: média ${fmt(r.ent)}/5 · Banda de Speaking: ${fmt(r.banda)}`;
  const fb = [cut(body.feedback || '', 1500), resumo].filter(Boolean).join('\n\n');
  await notion(`/pages/${id}`, 'PATCH', { properties: {
    'Speaking': { number: r.banda },
    'L&R média (0–5)': { number: r.lr != null ? Math.round(r.lr * 10) / 10 : null },
    'Interview média (0–5)': { number: r.ent != null ? Math.round(r.ent * 10) / 10 : null },
    'Feedback Speaking': { rich_text: rich(fb) },
    'Correção': { select: { name: 'Corrigido' } },
  } });
  const blocos = [bloco('heading_2', '✅ Avaliação do Speaking (Denise)'), bloco('paragraph', resumo), ...notas.map((x, i) => bloco('bulleted_list_item', `${i + 1}. ${x.tipo === 'entrevista' ? 'Interview' : 'Listen and Repeat'}: ${x.nota}/5`))];
  if (body.feedback) blocos.push(bloco('quote', cut(body.feedback, 1900)));
  try { await notion(`/blocks/${id}/children`, 'PATCH', { children: blocos }); } catch {}
  return { ok: true, speaking: r.banda, lr: r.lr, ent: r.ent };
}

/* ---------- roteador ---------- */
module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const acao = (req.query && req.query.acao) || 'enviar';
  try {
    if (acao === 'config') return res.status(200).json({ googleClientId: env('GOOGLE_CLIENT_ID'), ia: !!env('OPENAI_API_KEY'), pronuncia: !!(env('AZURE_SPEECH_KEY') && env('AZURE_SPEECH_REGION')) });

    if (acao === 'setup') {
      if (!env('SETUP_KEY') || req.query.chave !== env('SETUP_KEY')) return res.status(403).json({ error: 'Chave de setup incorreta' });
      if (env('TOEFL_ALUNOS_DB') && req.query.forcar !== '1') return res.status(400).json({ error: 'As bases já estão configuradas (TOEFL_ALUNOS_DB existe). Use &forcar=1 para criar outras.' });
      if (!env('NOTION_PARENT_PAGE')) return res.status(400).json({ error: 'Falta NOTION_PARENT_PAGE' });
      return res.status(200).json(await setup());
    }

    if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});

    if (acao === 'login') return res.status(200).json(await login(body));

    const sessao = lerSessao(body.token);
    if (!sessao) return res.status(401).json({ error: 'Sessão expirada. Entre de novo com o Google.' });
    if (acao === 'enviar') return res.status(200).json(await enviar(body, sessao));
    if (acao === 'voz') {
      const audio = await gerarVoz(body);
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('Cache-Control', 'private, max-age=31536000');
      return res.status(200).end(audio);
    }
    if (acao === 'pronuncia') return res.status(200).json(await avaliarPronuncia(body));
    if (acao === 'transcrever') return res.status(200).json(await transcrever(body));
    if (acao === 'vocab') return res.status(200).json(await vocab(body));
    if (acao === 'corrigir') return res.status(200).json(await corrigir(body, sessao));
    if (acao === 'gravacao') return res.status(200).json(await salvarGravacao(body, sessao));
    if (['painel', 'cadastrar', 'speakingPendentes', 'speakingDe', 'avaliarSpeaking'].includes(acao)) {
      if (!sessao.professora) return res.status(403).json({ error: 'Área exclusiva da professora' });
      const f = { painel, cadastrar, speakingPendentes, speakingDe, avaliarSpeaking }[acao];
      return res.status(200).json(await f(body, sessao));
    }
    if (acao === 'detalhe') return res.status(200).json(await detalhe(body, sessao));
    if (acao === 'historico') {
      const [itens, perfil] = await Promise.all([historico(sessao), perfilAluno(sessao)]);
      return res.status(200).json({ itens, perfil });
    }
    return res.status(404).json({ error: 'Ação desconhecida' });
  } catch (e) {
    return res.status(500).json({ error: String(e.message || e) });
  }
};
