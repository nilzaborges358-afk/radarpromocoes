const mlClient = require('../../src/integrations/mercadolivre/client');
const { searchProductOffers, generateShortLink } = require('../../src/integrations/shopee/client');
const netshoesClient = require('../../src/integrations/netshoes/client');
const { supabaseAdmin } = require('../../src/core/database/supabaseClient');
const { loadNetshoesCoupons, bestNetshoesCoupon } = require('../../src/core/coupons');
const { loadRecentIndex } = require('../../src/core/dedupe');
// "Promoção finalizada" (src/core/lifecycle.js). Se esse arquivo ainda não foi publicado, a busca segue normal,
// só sem finalizar promoções — nunca derruba a busca inteira.
let lifecycle;
try { lifecycle = require('../../src/core/lifecycle'); } catch { lifecycle = null; }
const reviveFields = async (...a) => (lifecycle ? lifecycle.reviveFields(...a) : {});
const metaSupported = async (...a) => (lifecycle && lifecycle.metaSupported ? lifecycle.metaSupported(...a) : false);
const markEnded = async (...a) => (lifecycle ? lifecycle.markEnded(...a) : 0);
const sweepStale = async (...a) => (lifecycle ? lifecycle.sweepStale(...a) : 0);

// Mercado Livre (lista de vigilância): a busca por categoria/palavra-chave do ML (/sites/MLB/search)
// responde 403 para apps comuns, então o scan confere os PRODUTOS da lista de vigilância um a um.
// Promoção = o ML informa preço "de" maior que o atual (sale_price) OU o preço atual caiu contra o
// que o sistema já viu nos últimos 7 dias (mesmo método da Shopee/Netshoes).
const ML_CONCURRENCY = 4;
const ML_MIN_DROP_PCT = 3;   // era 5 — mais produtos vigiados entram como promoção
const ML_HISTORY_DAYS = 7;
// Descoberta automática por palavra-chave (catálogo do ML): quantos produtos pedir por palavra, de
// quantas "páginas" sortear (variedade a cada busca) e o teto total por busca.
const ML_DISCOVERY_PAGE_SIZE = 10;
const ML_DISCOVERY_MAX_PAGE = 5;
const ML_DISCOVERY_MAX_CANDIDATES = 200;
const ML_DISCOVERY_CONCURRENCY = 8;
// "Disjuntor": se o ML recusar (403/erro) tantas consultas seguidas SEM nenhum sucesso, o scan para.
// Insistir em dezenas de consultas bloqueadas só gasta o tempo da função e pode agravar o bloqueio.
const ML_BLOCK_ABORT_AFTER = 8;
const ML_DISCOVERY_MIN_DISCOUNT_PCT = 7;  // era 10 — para voltar ao mais exigente, ponha 10

const MIN_DISCOUNT_PCT = 10; // era 15 — baixei pra achar mais resultado em categorias mais de nicho

// Variedade na Shopee: a cada busca, sorteia a ordenação (1 relevância, 2 mais
// vendidos, 5 maior comissão) e a página (1 a 3). Sem isso, a mesma lista de
// campeões de venda volta todos os dias.
const SHOPEE_SORT_ROTATION = [1, 2, 5];

// Tempo máximo gasto buscando (a função da Vercel é configurada para 60s no vercel.json).
// Passou disso, a busca para de abrir novas consultas e avisa quantas ficaram pra próxima.
const SCAN_BUDGET_MS = 48000;
const NETSHOES_CONCURRENCY = 3;
// Shopee: quantos produtos pedir POR palavra-chave (fixo — antes era 40 dividido pelo nº de palavras do grupo,
// então quanto mais palavras, menos produtos cada uma trazia) e quantas palavras buscar ao mesmo tempo.
const SHOPEE_PER_KEYWORD_LIMIT = 40;
const SHOPEE_CONCURRENCY = 2;
// Quantos produtos pedir por palavra-chave e de quantas páginas sortear. Antes eram só 30 por
// palavra (sempre os mesmos 30 do topo) — por isso o total parecia "fixo" em ~120 produtos.
const NETSHOES_PAGE_SIZE = 100;
const NETSHOES_MAX_PAGE = 3;

// Netshoes: não existe mais um "10% fixo". O produto entra como promoção quando o preço atual
// está abaixo do preço "normal" dele, qualquer que seja o tamanho da queda (5%, 8%, 23%...).
// - Preço normal = mediana dos preços que o sistema registrou nos últimos 7 dias.
// - Produto visto pela primeira vez (sem histórico ainda): usa o preço "de" informado pela Netshoes.
// NETSHOES_MIN_DROP_PCT é só um piso para ignorar variação de centavos (ponha 0 se quiser tudo).
const NETSHOES_MIN_DROP_PCT = 2;
const NETSHOES_HISTORY_DAYS = 7;       // janela de comparação
const NETSHOES_HISTORY_KEEP_DAYS = 30; // histórico mais velho que isso é apagado
const NETSHOES_HISTORY_MIN_GAP_HOURS = 6; // não grava o mesmo produto de novo em menos de 6h

// Shopee: o campo priceDiscountRate da API é só "preço de tabela vs preço de venda" do anúncio —
// muitos vendedores deixam um preço de tabela inflado PARA SEMPRE, então ele aparece como "desconto"
// em toda busca, sem nunca ter havido queda real. Por isso a Shopee agora usa o mesmo método da
// Netshoes: só é promoção quando o preço ATUAL está abaixo do que o sistema já viu nos últimos 7 dias.
const SHOPEE_MIN_DROP_PCT = 3;              // queda real mínima contra o histórico (era 5)
const SHOPEE_ACCEPT_LISTED_DISCOUNT = true;  // true = aceita também o "desconto de tabela" (marcado como tal; false = só queda comprovada)
const SHOPEE_LISTED_MIN_PCT = 30;           // desconto de tabela mínimo para entrar (usado só se a linha acima for true)
// Teto: vendedor que inflou o preço de tabela aparece como "90% OFF" (De R$ 1.990 por R$ 199) — quase sempre falso.
// Acima disso o desconto de tabela é descartado; só entra se a QUEDA de verdade estiver no histórico do sistema.
const SHOPEE_LISTED_MAX_PCT = 60;

// Netshoes por CUPOM: o feed da Rakuten não informa promoção de produto, mas informa os cupons ativos.
// Produto + cupom válido para ele = oferta real ("R$ X na loja, R$ Y com o cupom CÓDIGO").
const NETSHOES_COUPON_MIN_PCT = 5;          // desconto mínimo do cupom para virar oferta
const NETSHOES_COUPON_MAX_PER_SCAN = 20;    // teto de ofertas por cupom em cada busca (cupom do site todo vale pra tudo)

// GET  /api/scan/mercadolivre?groups=id1,id2,none
// POST /api/scan/mercadolivre   { groups: ['id1','id2','none'] }   (usado pelo painel — não tem limite de tamanho de URL)
// GET /api/scan/shopee?groups=id1,id2
// Antes eram 2 functions separadas — juntei num arquivo dinâmico só.
module.exports = async function handler(req, res) {
  const slug = req.query.marketplace;
  if (slug === 'mercadolivre') return scanMercadoLivre(req, res);
  if (slug === 'shopee') return scanShopee(req, res);
  if (slug === 'amazon') return scanAmazon(req, res);
  if (slug === 'netshoes') return scanNetshoes(req, res);
  res.status(404).json({ error: `Marketplace "${slug}" não suportado.` });
};

// ---------------- Utilitários de grupos ----------------

function cleanText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function normKey(value) {
  return cleanText(value).toLowerCase();
}

function splitKeywords(value) {
  return String(value || '').split(',').map(cleanText).filter(Boolean);
}

// Lista de ids de grupos escolhidos no painel (null = sem filtro, vale tudo).
function getGroupsParam(req) {
  if (req.method === 'POST') {
    const list = req.body && req.body.groups;
    if (Array.isArray(list)) return list.map(String).filter(Boolean);
    if (typeof list === 'string' && list) return list.split(',').filter(Boolean);
    return null;
  }
  return req.query.groups ? String(req.query.groups).split(',').filter(Boolean) : null;
}

// Lote de palavras-chave escolhido pelo painel (null = todas as palavras dos grupos escolhidos).
// O painel manda as palavras em lotes pequenos, para nenhuma ficar de fora por limite de tempo.
function getKeywordsParam(req) {
  const raw = req.method === 'POST'
    ? (req.body && req.body.keywords)
    : (req.query.keywords ? String(req.query.keywords).split('|') : null);
  if (!Array.isArray(raw)) return null;
  const set = new Set(raw.map(normKey).filter(Boolean));
  return set.size ? set : null;
}

// Mantém só as palavras do lote dentro de cada grupo (e descarta grupos que ficaram sem palavra).
function filterGroupKeywords(groups, keywordSet) {
  if (!keywordSet) return groups;
  return (groups || [])
    .map((g) => {
      const kws = g.keywords.filter((k) => keywordSet.has(normKey(k)));
      return { ...g, keywords: kws, search_keyword: kws.join(', ') };
    })
    .filter((g) => g.keywords.length > 0);
}

// Cada grupo escolhe em quais marketplaces roda (coluna watch_groups.marketplaces).
// Vazio/ausente = roda em todos (é o caso dos grupos antigos).
function groupRunsOn(row, slug) {
  const list = row && row.marketplaces;
  return !Array.isArray(list) || list.length === 0 || list.includes(slug);
}

// Tudo que tem o MESMO nome vira UM grupo só, com todas as palavras-chave somadas
// (sem repetir). Assim 30 linhas "Beleza" viram 1 grupo "Beleza" — e a mesma palavra
// nunca é buscada duas vezes.
function mergeGroupsByName(rows) {
  const sorted = [...(rows || [])].sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
  const map = new Map();
  for (const g of sorted) {
    const key = normKey(g.name);
    if (!map.has(key)) map.set(key, { id: g.id, ids: [], name: cleanText(g.name), keywords: [] });
    const merged = map.get(key);
    merged.ids.push(g.id);
    for (const kw of splitKeywords(g.search_keyword || g.name)) {
      if (!merged.keywords.some((k) => normKey(k) === normKey(kw))) merged.keywords.push(kw);
    }
  }
  return [...map.values()].map((m) => ({ ...m, search_keyword: m.keywords.join(', ') }));
}

// ---------------- Mercado Livre ----------------

async function scanMercadoLivre(req, res) {
  try {
    const startedAt = Date.now();
    const { data: marketplace } = await supabaseAdmin
      .from('marketplaces')
      .select('id')
      .eq('slug', 'mercadolivre')
      .single();

    const { data: allProducts } = await supabaseAdmin
      .from('products')
      .select('*')
      .eq('marketplace_id', marketplace.id);

    const groupsParam = getGroupsParam(req);
    const keywordSet = getKeywordsParam(req);
    // Em lotes, os produtos vigiados só são conferidos no primeiro lote (o painel manda products:false nos demais).
    const includeProducts = !(req.method === 'POST' && req.body && req.body.products === false);
    const products = !includeProducts ? [] : groupsParam
      ? (allProducts || []).filter((p) => groupsParam.includes(p.watch_group_id || 'none'))
      : allProducts || [];

    // Grupos marcados no painel (menos "Sem grupo") com palavras-chave = busca automática de promoções.
    const { data: allGroups } = await supabaseAdmin.from('watch_groups').select('*');
    const selectedGroups = groupsParam
      ? (allGroups || []).filter((g) => groupsParam.includes(g.id))
      : allGroups || [];
    const discoveryGroups = filterGroupKeywords(mergeGroupsByName(selectedGroups.filter((g) => groupRunsOn(g, 'mercadolivre'))), keywordSet).filter((g) => g.keywords.length > 0);

    if (products.length === 0 && discoveryGroups.length === 0) {
      res.status(200).json({
        ok: true,
        productsChecked: 0,
        promotionsFound: 0,
        errors: [],
        note: 'Nada para buscar: não há produtos na lista de vigilância do Mercado Livre nem grupos com palavras-chave marcados.',
      });
      return;
    }

    // Token da sua conta, renovado se vencido (a doc do ML exige "Authorization: Bearer" nas chamadas).
    const { token, reason: tokenReason } = await mlClient.getAccessToken(supabaseAdmin);

    // Histórico dos últimos 7 dias de todos os produtos, numa consulta só (em lotes de 100 ids).
    const since = new Date(Date.now() - ML_HISTORY_DAYS * 86400000).toISOString();
    const history = new Map();
    for (const ids of chunk(products.map((p) => p.id), 100)) {
      const { data: rows } = await supabaseAdmin
        .from('product_price_history')
        .select('product_id, price')
        .in('product_id', ids)
        .gte('checked_at', since);
      for (const r of rows || []) {
        if (!history.has(r.product_id)) history.set(r.product_id, []);
        history.get(r.product_id).push(Number(r.price));
      }
    }

    const ctx = { token, history, marketplaceId: marketplace.id };
    const stats = { found: 0, checked: 0, skipped: 0, blocked: 0, notReached: 0, via: {}, statuses: {}, errors: [] };

    for (const batch of chunk(products, ML_CONCURRENCY)) {
      if (Date.now() - startedAt > SCAN_BUDGET_MS) {
        stats.skipped += batch.length;
        continue;
      }
      if (stats.checked === 0 && stats.blocked >= ML_BLOCK_ABORT_AFTER) {
        stats.notReached += batch.length; // disjuntor: o ML está bloqueando tudo, não adianta continuar
        continue;
      }
      await Promise.all(
        batch.map(async (product) => {
          try {
            const r = await checkMlProduct(product, ctx);
            stats.checked += 1;
            stats.found += r.found;
            stats.via[r.source] = (stats.via[r.source] || 0) + 1;
          } catch (err) {
            stats.errors.push(`${product.source_item_id}: ${err.message}`);
            for (const st of err.statuses || []) stats.statuses[st] = (stats.statuses[st] || 0) + 1;
            if ((err.statuses || []).includes(403)) stats.blocked += 1;
          }
        })
      );
    }

    // ----- Descoberta automática por palavra-chave (o ML bloqueia /sites/MLB/search; usa o catálogo) -----
    const disc = { searched: 0, candidates: 0, checked: 0, found: 0, searchErrors: [], failed: 0, blocked: 0, notReached: 0, statuses: {}, reasons: {}, skippedKeywords: [] };
    if (discoveryGroups.length > 0 && Date.now() - startedAt < SCAN_BUDGET_MS) {
      await discoverMlPromotions({ groups: discoveryGroups, ctx, startedAt, disc });
      stats.found += disc.found;
    }

    const swept = (stats.checked + disc.searched) > 0 ? await sweepStale(supabaseAdmin, marketplace.id) : 0;

    if (stats.errors.length) {
      await supabaseAdmin.from('integration_logs').insert({
        marketplace_id: marketplace.id,
        level: 'error',
        message: `Scan ML: ${stats.errors.length} de ${products.length} produtos falharam. Exemplo: ${stats.errors[0]}`.slice(0, 900),
      });
    }

    const notes = [];
    if (!token) notes.push(`Sem token válido da sua conta do ML: ${tokenReason}.`);
    if (swept > 0) notes.push(`${swept} promoção(ões) marcada(s) como finalizada(s) (sem aparecer nas buscas há dias).`);
    const via = Object.entries(stats.via).map(([k, v]) => `${v} via ${k}`).join(', ');
    if (via) notes.push(`Leitura: ${via}.`);
    if (stats.skipped) notes.push(`${stats.skipped} produto(s) ficaram para a próxima busca (tempo máximo do servidor).`);
    if (discoveryGroups.length > 0) {
      if (disc.searched > 0) {
        notes.push(
          `Busca automática: ${disc.searched} palavra(s) pesquisada(s) no catálogo, ${disc.candidates} produto(s) avaliado(s), ${disc.found} promoção(ões) nova(s).`
        );
      }
      const topReasons = Object.entries(disc.reasons).sort((a, b) => b[1] - a[1]).slice(0, 3);
      if (topReasons.length > 0) {
        notes.push(`Motivos de produtos sem preço: ${topReasons.map(([m, n]) => `${n}× ${m}`).join(' | ')}`);
      }
      if (disc.searchErrors.length > 0) {
        const all403 = disc.searched === 0 && (disc.statuses[403] || 0) > 0;
        notes.push(
          all403
            ? 'A busca por palavra-chave no catálogo do ML também respondeu 403 para o seu app — nesse caso o ML não libera descoberta automática e só resta a lista de vigilância (ou pedir liberação em Suporte → Acessos → Desbloqueio/Forbidden).'
            : `Busca automática com erro: ${disc.searchErrors[0]}`
        );
      }
    }
    if (stats.errors.length && stats.checked === 0 && (stats.statuses[403] || 0) > 0) {
      notes.push(
        'O Mercado Livre respondeu 403 (bloqueio) para todas as consultas. Confira no DevCenter do ML se o app NÃO tem lista de IPs permitidos (a Vercel usa IPs variáveis), reconecte a conta em /api/auth/mercadolivre e, se persistir, abra pedido em Suporte → Acessos → Desbloqueio/Forbidden.'
      );
    }
    if (stats.notReached > 0 || disc.notReached > 0) {
      notes.push(
        `Busca interrompida de propósito: o ML recusou ${ML_BLOCK_ABORT_AFTER} consultas seguidas sem nenhum sucesso, então ${stats.notReached + disc.notReached} consulta(s) nem foram tentadas — insistir só gastaria tempo e poderia agravar o bloqueio. Corrija o acesso do app (veja acima) e rode de novo.`
      );
    }
    if (stats.checked > 0 && stats.found === 0) {
      notes.push(
        `${stats.checked} produto(s) consultado(s), nenhum em promoção agora (sem preço "de" maior e sem queda de ${ML_MIN_DROP_PCT}% ou mais contra os últimos ${ML_HISTORY_DAYS} dias — a comparação com o histórico só passa a valer depois de algumas buscas).`
      );
    }

    res.status(200).json({
      ok: true,
      productsChecked: stats.checked + disc.checked,
      promotionsFound: stats.found,
      keywordsSearched: disc.searched,
      keywordsFailed: disc.failed,
      skippedKeywords: disc.skippedKeywords,
      errors: stats.errors,
      note: notes.join(' ') || undefined,
    });
  } catch (err) {
    res.status(500).json({ error: `Erro no servidor: ${err.message}` });
  }
}

// Salva/atualiza a promoção de um produto do Mercado Livre. A chave é o PRODUTO (não o preço):
// se o preço mudou, atualiza a mesma linha em vez de criar outra — assim o mesmo produto não vira duas
// promoções (nem é disparado duas vezes só porque caiu mais 2 reais).
async function saveMlPromotion(ctx, { product, snap, previousPrice, discountRate, groupId, keyword, source }) {
  const now = new Date().toISOString();
  const { data: rows } = await supabaseAdmin
    .from('promotions')
    .select('id, watch_group_id')
    .eq('product_id', product.id)
    .order('detected_at', { ascending: false })
    .limit(1);
  const existing = rows && rows[0];
  if (existing) {
    await supabaseAdmin.from('promotions').update({
      current_price: snap.price,
      previous_price: previousPrice,
      discount_rate: discountRate,
      watch_group_id: existing.watch_group_id || groupId || null,
      ...(await reviveFields(supabaseAdmin)),
      last_seen_at: now,
    }).eq('id', existing.id);
    return false;
  }
  const { error, duplicate } = await insertPromotions({
    marketplace_id: ctx.marketplaceId,
    product_id: product.id,
    watch_group_id: groupId || null,
    matched_keyword: keyword || null,
    title: product.title || snap.title,
    image_url: product.image_url || snap.thumbnail,
    original_url: product.permalink || snap.permalink,
    current_price: snap.price,
    previous_price: previousPrice,
    discount_rate: discountRate,
    source,
    status: 'PENDING',
    last_seen_at: now,
  });
  return !error && !duplicate;
}

async function discoverMlPromotions({ groups, ctx, startedAt, disc }) {
  // 1) palavras-chave -> produtos de catálogo (página sorteada para variar a cada busca)
  const candidates = new Map(); // id -> { id, title, group }
  const tasks = [];
  for (const g of groups) for (const kw of g.keywords) tasks.push({ group: g, kw });
  shuffle(tasks);
  for (const batch of chunk(tasks, 3)) {
    if (Date.now() - startedAt > SCAN_BUDGET_MS * 0.5) { // metade do tempo para buscar, metade para conferir preços
      batch.forEach((t) => disc.skippedKeywords.push(t.kw));
      continue;
    }
    if (disc.searched === 0 && disc.failed >= ML_BLOCK_ABORT_AFTER) { // disjuntor: o ML recusou todas as buscas
      batch.forEach((t) => disc.skippedKeywords.push(t.kw));
      continue;
    }
    await Promise.all(
      batch.map(async ({ group, kw }) => {
        const offset = Math.floor(Math.random() * ML_DISCOVERY_MAX_PAGE) * ML_DISCOVERY_PAGE_SIZE;
        try {
          const list = await mlClient.searchCatalogProducts({
            q: kw, token: ctx.token, limit: ML_DISCOVERY_PAGE_SIZE, offset,
          });
          disc.searched += 1;
          for (const r of list) if (!candidates.has(r.id)) candidates.set(r.id, { ...r, group, keyword: kw });
        } catch (err) {
          disc.failed += 1; // a palavra FOI tentada; o ML recusou (nao adianta repetir)
          disc.searchErrors.push(`"${kw}": ${err.message}`);
          if (err.status) disc.statuses[err.status] = (disc.statuses[err.status] || 0) + 1;
        }
      })
    );
  }

  // 2) confere preço de cada candidato; só vira promoção se o ML mostra preço "de" maior com desconto mínimo
  const list = [...candidates.values()].slice(0, ML_DISCOVERY_MAX_CANDIDATES);
  disc.candidates = list.length;
  let processed = 0;
  for (const batch of chunk(list, ML_DISCOVERY_CONCURRENCY)) {
    if (Date.now() - startedAt > SCAN_BUDGET_MS) break;
    if (disc.checked === 0 && disc.blocked >= ML_BLOCK_ABORT_AFTER) { // disjuntor
      disc.notReached = list.length - processed;
      break;
    }
    processed += batch.length;
    await Promise.all(
      batch.map(async (cand) => {
        try {
          const snap = await mlClient.getItemSnapshot({ id: cand.id, kind: 'catalog', token: ctx.token });
          disc.checked += 1;
          if (!snap.regularPrice || snap.regularPrice <= snap.price) return;
          const pct = ((snap.regularPrice - snap.price) / snap.regularPrice) * 100;
          if (pct < ML_DISCOVERY_MIN_DISCOUNT_PCT) return;

          const { data: product } = await supabaseAdmin
            .from('products')
            .upsert(
              {
                marketplace_id: ctx.marketplaceId,
                source_item_id: cand.id,
                title: snap.title || cand.title || 'Produto do Mercado Livre',
                image_url: snap.thumbnail,
                permalink: `https://www.mercadolivre.com.br/p/${cand.id}`,
                watch_group_id: cand.group.id,
                last_checked_at: new Date().toISOString(),
              },
              { onConflict: 'marketplace_id,source_item_id' }
            )
            .select()
            .single();
          if (!product) return;

          await supabaseAdmin.from('product_price_history').insert({ product_id: product.id, price: snap.price });

          const created = await saveMlPromotion(ctx, {
            product, snap, previousPrice: snap.regularPrice, discountRate: Number(pct.toFixed(2)),
            groupId: cand.group.id, keyword: cand.keyword, source: 'catalog_search',
          });
          if (created) disc.found += 1;
        } catch (err) {
          // getItemSnapshot informa os códigos em err.statuses (lista); err.status só existe em outros erros
          const codes = [...(err.statuses || []), ...(err.status ? [err.status] : [])];
          for (const st of codes) disc.statuses[st] = (disc.statuses[st] || 0) + 1;
          if (codes.includes(403)) disc.blocked += 1;
          // agrupa por motivo (sem o código do produto) para o relatório mostrar o padrão, não só o 1º erro
          const reason = String(err.message).replace(/MLB\d+/g, 'MLB…').slice(0, 220);
          disc.reasons[reason] = (disc.reasons[reason] || 0) + 1;
        }
      })
    );
  }
}

async function checkMlProduct(product, ctx) {
  const snap = await mlClient.getItemSnapshot({
    id: product.source_item_id,
    kind: mlClient.kindFromStored(product.source_item_id, product.permalink),
    token: ctx.token,
    url: product.permalink,
  });

  await supabaseAdmin
    .from('products')
    .update({ last_checked_at: new Date().toISOString() })
    .eq('id', product.id);

  await supabaseAdmin.from('product_price_history').insert({ product_id: product.id, price: snap.price });

  // 1) O próprio ML marca promoção (preço "de" maior que o atual ou promotion_id).
  const listedPromo = Boolean(snap.promotionId) || Boolean(snap.regularPrice && snap.regularPrice > snap.price);

  // 2) Queda real contra o que o sistema já viu (precisa de pelo menos 2 registros anteriores).
  const prior = ctx.history.get(product.id) || [];
  const normal = prior.length >= 2 ? median(prior) : null;
  const realDrop = Boolean(normal && snap.price < normal * (1 - ML_MIN_DROP_PCT / 100));

  if (!listedPromo && !realDrop) {
    // O próprio produto foi conferido e não está em promoção: o que estava salvo dele é promoção finalizada.
    const { data: active } = await supabaseAdmin.from('promotions').select('id').eq('product_id', product.id).neq('status', 'IGNORED');
    await markEnded(supabaseAdmin, (active || []).map((r) => r.id), 'O Mercado Livre não mostra mais promoção neste produto');
    return { found: 0, source: snap.source };
  }

  const previousPrice = snap.regularPrice && snap.regularPrice > snap.price ? snap.regularPrice : realDrop ? normal : null;
  const discountRate = previousPrice
    ? Number((((previousPrice - snap.price) / previousPrice) * 100).toFixed(2))
    : null;

  const created = await saveMlPromotion(ctx, {
    product, snap, previousPrice, discountRate,
    groupId: product.watch_group_id, keyword: null, source: 'watchlist_check',
  });
  return { found: created ? 1 : 0, source: snap.source };
}

// ---------------- Amazon ----------------
//
// A Creators API da Amazon (que substituiu a antiga PA-API, desativada em 2026)
// só libera consulta de catálogo depois que a conta de Associado tiver pelo
// menos 10 vendas qualificadas nos últimos 30 dias — é uma trava da própria
// Amazon, documentada por eles. Enquanto isso, não dá pra implementar a
// chamada de verdade sem arriscar inventar um endpoint que eu não confirmei.
// Assim que a conta atingir o requisito e a documentação completa abrir,
// essa função troca por uma implementação real.
async function scanAmazon(req, res) {
  try {
    const { data: marketplace } = await supabaseAdmin
      .from('marketplaces')
      .select('id')
      .eq('slug', 'amazon')
      .single();

    const { data: creds } = await supabaseAdmin
      .from('marketplace_credentials')
      .select('client_id, client_secret, extra_credential')
      .eq('marketplace_id', marketplace.id)
      .maybeSingle();

    if (!creds?.client_id || !creds?.client_secret || !creds?.extra_credential) {
      res.status(400).json({ error: 'Credenciais da Amazon não cadastradas. Vá em /marketplaces.html.' });
      return;
    }

    res.status(200).json({
      ok: true,
      productsChecked: 0,
      promotionsFound: 0,
      errors: [],
      note:
        'Credenciais salvas, mas a Creators API da Amazon só libera consulta depois que sua conta tiver 10 vendas qualificadas nos últimos 30 dias. Assim que isso acontecer, me avise pra eu implementar a busca de verdade.',
    });
  } catch (err) {
    res.status(500).json({ error: `Erro no servidor: ${err.message}` });
  }
}

// ---------------- Netshoes (via Rakuten Advertising) ----------------

async function scanNetshoes(req, res) {
  try {
    const { data: marketplace } = await supabaseAdmin
      .from('marketplaces')
      .select('id')
      .eq('slug', 'netshoes')
      .single();

    const { data: creds } = await supabaseAdmin
      .from('marketplace_credentials')
      .select('client_id, client_secret, extra_credential, extra_credential_2, extra_credential_3')
      .eq('marketplace_id', marketplace.id)
      .maybeSingle();

    if (!creds?.extra_credential || !creds?.extra_credential_2) {
      res.status(400).json({ error: 'Credenciais da Netshoes/Rakuten incompletas. Vá em /marketplaces.html.' });
      return;
    }

    const publisherId = creds.extra_credential;
    const mid = creds.extra_credential_2;

    // A busca de produtos da Rakuten usa até DOIS tokens:
    //  1) o token do Web Services (painel Rakuten: link "APIs" no rodapé da página), fixo;
    //  2) um token OAuth, gerado a cada busca (vale ~4h) com Client ID/Secret.
    const webServicesToken = creds.extra_credential_3;
    if (!webServicesToken) {
      res.status(400).json({
        error: 'Falta o Web Services Token da Rakuten (painel Rakuten: link "APIs" no rodapé da página). Cole em /marketplaces.html.',
      });
      return;
    }
    if (!creds.client_id || !creds.client_secret) {
      res.status(400).json({ error: 'Faltam o Client ID e o Client Secret da Rakuten em /marketplaces.html.' });
      return;
    }

    // Se o login automático falhar, ainda dá pra tentar as outras formas (só com o Web Services Token).
    // O motivo da falha entra no relatório final em vez de derrubar a busca inteira.
    const auth = { accessToken: null, webServicesToken, strategy: null };
    let tokenError = null;
    try {
      auth.accessToken = await netshoesClient.getAccessToken(creds.client_id, creds.client_secret, publisherId);
    } catch (err) {
      tokenError = err.message;
    }

    // Cupons ativos da Netshoes (para montar ofertas "produto + cupom"). Falha aqui não derruba a busca.
    let couponList = [];
    let couponNote = null;
    try {
      const loaded = await loadNetshoesCoupons({ auth, mid, tokenError });
      if (loaded.error) couponNote = loaded.error;
      else couponList = loaded.coupons.filter((c) => c.code);
    } catch (err) {
      couponNote = err.message;
    }
    const couponCtx = { list: couponList, left: NETSHOES_COUPON_MAX_PER_SCAN, deals: 0 };

    const { data: allGroups } = await supabaseAdmin.from('watch_groups').select('*');
    const groupsParam = getGroupsParam(req);
    const selectedRows = groupsParam ? (allGroups || []).filter((g) => groupsParam.includes(g.id)) : allGroups;
    // Só entram grupos configurados para rodar na Netshoes (e, se o painel mandou um lote, só as palavras do lote).
    const groups = filterGroupKeywords(mergeGroupsByName((selectedRows || []).filter((g) => groupRunsOn(g, 'netshoes'))), getKeywordsParam(req));

    // Produtos já salvos nos últimos 14 dias (para não repetir o mesmo produto de outro vendedor).
    const recent = await loadRecentIndex(supabaseAdmin, marketplace.id);
    const dedupeCtx = { index: recent.index };

    if (groups.length === 0) {
      res.status(200).json({
        ok: true,
        groupsSearched: 0,
        productsChecked: 0,
        promotionsFound: 0,
        errors: [],
        note: 'Nenhum grupo para buscar na Netshoes — ela busca por palavra-chave, então marque pelo menos um grupo que esteja configurado para rodar na Netshoes (Lista de vigilância > caixinhas "Roda em").',
      });
      return;
    }

    // Uma tarefa por palavra-chave (cada palavra só é buscada uma vez, mesmo que apareça em dois grupos).
    const tasks = [];
    const seenKeywords = new Set();
    for (const group of groups) {
      for (const keyword of group.keywords) {
        const key = normKey(keyword);
        if (seenKeywords.has(key)) continue;
        seenKeywords.add(key);
        tasks.push({ group, keyword });
      }
    }
    shuffle(tasks);

    const startedAt = Date.now();
    const seenUrls = new Set();
    const errors = [];
    const emptySamples = [];
    let found = 0;
    let itemsSeen = 0;
    let withDiscount = 0;
    let done = 0;
    let skipped = 0;
    const skippedKeywords = [];
    let loggedErrors = 0;
    let nextTask = 0;
    const totals = { withSale: 0, maxDiscount: 0, sample: null, withHistory: 0, historyError: null, newlyTracked: 0, withFeedDiscount: 0, parsedItems: 0, changed: 0, rose: 0, oldestMs: 0, duplicates: 0, ended: 0 };

    async function worker() {
      while (nextTask < tasks.length) {
        const task = tasks[nextTask++];
        if (Date.now() - startedAt > SCAN_BUDGET_MS) { skipped += 1; skippedKeywords.push(task.keyword); continue; }
        try {
          const page = 1 + Math.floor(Math.random() * NETSHOES_MAX_PAGE);
          const items = await netshoesClient.searchProducts(auth, mid, task.keyword, { max: NETSHOES_PAGE_SIZE, page });
          done += 1;
          itemsSeen += items.length;
          if (!items.length && items.rawSample && emptySamples.length < 1) emptySamples.push(`"${task.keyword}": ${items.rawSample}`);
          const result = await processNetshoesItems(items, marketplace.id, task.group, publisherId, mid, seenUrls, couponCtx, dedupeCtx, task.keyword);
          found += result.found;
          withDiscount += result.withDiscount;
          totals.withSale += result.stats.withSale;
          totals.maxDiscount = Math.max(totals.maxDiscount, result.stats.maxDiscount);
          if (!totals.sample) totals.sample = result.stats.sample;
          totals.withHistory += result.stats.withHistory;
          totals.newlyTracked += result.stats.newlyTracked;
          totals.withFeedDiscount += result.stats.withFeedDiscount;
          totals.parsedItems += result.stats.parsedItems;
          totals.changed += result.stats.changed;
          totals.rose += result.stats.rose;
          totals.duplicates += result.stats.duplicates;
          totals.ended += result.stats.ended || 0;
          if (result.stats.oldestMs && (!totals.oldestMs || result.stats.oldestMs < totals.oldestMs)) totals.oldestMs = result.stats.oldestMs;
          if (!totals.historyError && result.stats.historyError) totals.historyError = result.stats.historyError;
        } catch (err) {
          errors.push(`${task.group.name} / "${task.keyword}": ${err.message}`);
          if (loggedErrors < 5) {
            loggedErrors += 1;
            await supabaseAdmin.from('integration_logs').insert({
              marketplace_id: marketplace.id,
              level: 'error',
              message: `Falha ao buscar produtos Netshoes para "${task.keyword}" (grupo ${task.group.name}) [web services token ${String(webServicesToken).length} caracteres]${tokenError ? ` [login automático falhou: ${tokenError}]` : ''}: ${err.message}`,
            });
          }
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(NETSHOES_CONCURRENCY, tasks.length) }, worker));

    // Limpeza: histórico com mais de 30 dias não serve para nada (a comparação usa 7).
    if (!totals.historyError) {
      const keepSince = new Date(Date.now() - NETSHOES_HISTORY_KEEP_DAYS * 864e5).toISOString();
      await supabaseAdmin.from('promotion_price_history').delete().eq('marketplace_id', marketplace.id).lt('checked_at', keepSince);
    }

    const swept = done > 0 ? await sweepStale(supabaseAdmin, marketplace.id) : 0;
    const couponDiag = couponNote
      ? ` Cupons da Netshoes: não consegui ler (${couponNote}).`
      : ` Cupons ativos com código: ${couponList.length}${couponCtx.deals ? `; ${couponCtx.deals} oferta(s) criada(s) por cupom` : ''}.`;
    const attempted = done + errors.length;
    const allFailed = attempted > 0 && errors.length === attempted;
    const parts = [];
    if (allFailed) {
      parts.push(`Todas as buscas da Netshoes falharam. ${errors[0]}${tokenError ? ` (login automático: ${tokenError})` : ''}`);
    } else if (itemsSeen === 0) {
      parts.push(`A Netshoes não devolveu nenhum produto para ${done} palavra(s)-chave.${emptySamples.length ? ` Exemplo da resposta recebida — ${emptySamples[0]}` : ''}`);
    } else if (found === 0) {
      const historyDays = totals.oldestMs ? Math.max(0, Math.floor((Date.now() - totals.oldestMs) / 864e5)) : 0;
      const frozen = totals.withHistory >= 50 && totals.changed === 0
        ? ' Nenhum dos produtos acompanhados mudou de preço desde que comecei a registrar: o feed da Rakuten parece não refletir as promoções da Netshoes.'
        : '';
      const diag = `Diagnóstico: ${totals.parsedItems} produto(s) lidos, ${totals.withFeedDiscount} com preço "de" maior que o atual no feed da Netshoes, ${totals.withHistory} com histórico de preço (${totals.newlyTracked} registrados agora; histórico mais antigo: ${historyDays} dia(s)); ${totals.changed} já tiveram o preço alterado (${totals.rose} subiram); maior queda vista: ${Math.round(totals.maxDiscount)}%.${frozen}${totals.sample ? ` Exemplo da resposta: ${totals.sample}.` : ''}`;
      if (withDiscount) {
        parts.push(`A Netshoes devolveu ${itemsSeen} produto(s); ${withDiscount} em promoção, mas todos já estavam salvos no painel. ${diag}${couponDiag}`);
      } else {
        parts.push(`A Netshoes devolveu ${itemsSeen} produto(s) pela busca de palavra-chave (a busca traz produtos do catálogo, não só os em promoção), mas nenhum está abaixo do preço normal (queda mínima de ${NETSHOES_MIN_DROP_PCT}%) nem tem cupom que valha para ele. ${diag}${couponDiag}`);
      }
    }
    if (totals.duplicates) parts.push(`${totals.duplicates} produto(s) repetido(s) (mesmo produto, outro anúncio) foram descartados.`);
    if (totals.ended + swept > 0) parts.push(`${totals.ended + swept} promoção(ões) marcada(s) como finalizada(s).`);
    if (found > 0 && couponNote) parts.push(`Aviso: não consegui ler os cupons da Netshoes (${couponNote}).`);
    if (found > 0 && couponCtx.deals) parts.push(`${couponCtx.deals} das ofertas vieram de cupom ativo da Netshoes.`);
    if (totals.historyError) parts.push(`Histórico de preços indisponível (${totals.historyError}). Rode o arquivo 0003_promotion_price_history.sql no Supabase; enquanto isso a comparação usa só o preço "de" da Netshoes.`);
    if (skipped) parts.push(`${skipped} palavra(s)-chave ficaram para a próxima busca (limite de tempo). Clique em buscar de novo para continuar.`);
    if (!allFailed && errors.length) parts.push(`${errors.length} palavra(s)-chave falharam: ${errors[0]}`);

    res.status(200).json({
      ok: true,
      groupsSearched: groups.length,
      keywordsSearched: done,
      skippedKeywords,
      endedPromotions: totals.ended + swept,
      productsChecked: itemsSeen,
      promotionsFound: found,
      errors,
      note: parts.length ? parts.join(' ') : undefined,
    });
  } catch (err) {
    res.status(500).json({ error: `Erro no servidor: ${err.message}` });
  }
}

// Converte "199.90", "199,90", "1.299,90" ou "1,299.90" em número.
// O último separador (ponto ou vírgula) é o decimal; o outro é separador de milhar.
function parsePrice(value) {
  if (value === null || value === undefined || value === '') return null;
  let s = String(value).replace(/[^\d.,-]/g, '');
  if (!s) return null;
  const lastDot = s.lastIndexOf('.');
  const lastComma = s.lastIndexOf(',');
  if (lastDot >= 0 && lastComma >= 0) {
    if (lastComma > lastDot) s = s.replace(/\./g, '').replace(',', '.');
    else s = s.replace(/,/g, '');
  } else if (lastComma >= 0) {
    s = s.replace(',', '.');
  }
  const n = parseFloat(s);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null; // sempre 2 casas
}

// Embaralha a lista NO LUGAR. Com listas grandes de palavras-chave, o tempo de busca acaba antes de
// chegar nas últimas — sem embaralhar, as mesmas palavras do fim da lista nunca eram buscadas.
// Embaralhando, cada busca cobre palavras diferentes e, rodando algumas vezes, tudo é coberto.
// Salva promoção(ões) novas. Guarda também a palavra-chave que a achou (matched_keyword).
// Se a coluna ainda não existir no banco (SQL 0010 não rodado), salva igual, só sem a palavra.
async function insertPromotions(rows) {
  const many = Array.isArray(rows);
  const strip = ({ matched_keyword, ...rest }) => rest;
  const isDup = (e) => e && (e.code === '23505' || /duplicate key|unique constraint/i.test(e.message || ''));
  let payload = rows;
  let { error } = await supabaseAdmin.from('promotions').insert(payload);
  if (error && /matched_keyword/i.test(error.message || '')) {
    payload = many ? rows.map(strip) : strip(rows);
    ({ error } = await supabaseAdmin.from('promotions').insert(payload));
  }
  // Trava do banco contra duplicata (índice único do SQL 0005): outra busca gravou o mesmo link um instante antes.
  // Não é erro — o produto já está no painel. Em lote, regrava um por um pulando só os repetidos.
  if (isDup(error)) {
    if (!many) return { error: null, duplicate: true };
    let firstError = null;
    for (const row of payload) {
      const r = await supabaseAdmin.from('promotions').insert(row);
      if (r.error && !isDup(r.error) && !firstError) firstError = r.error;
    }
    return { error: firstError };
  }
  return { error };
}

// Para promoções já salvas que ainda não têm palavra-chave: preenche. (Só se a coluna existir.)
function keywordPatch(existing, keyword) {
  return ('matched_keyword' in existing && !existing.matched_keyword && keyword) ? { matched_keyword: keyword } : {};
}

function shuffle(list) {
  for (let i = list.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

function chunk(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

function median(values) {
  const sorted = [...values].sort((x, y) => x - y);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Os campos vêm da leitura do XML da Rakuten (ver parseProductSearchXml no client.js).
// Grava em LOTE (poucas idas ao banco por palavra-chave, em vez de 2-3 por produto) —
// era isso que deixava a busca lenta a ponto de estourar o tempo da Vercel.
//
// Regra de promoção (sem porcentagem fixa):
//   preço normal = mediana dos preços registrados nos últimos 7 dias
//                  (se o produto ainda não tem histórico: o preço "de" da Netshoes)
//   é promoção quando preço atual < preço normal em pelo menos NETSHOES_MIN_DROP_PCT.
async function processNetshoesItems(items, marketplaceId, group, publisherId, mid, seenUrls, couponCtx, dedupeCtx, keyword) {
  const stats = { ended: 0, withSale: 0, maxDiscount: 0, sample: null, withHistory: 0, historyError: null, newlyTracked: 0, withFeedDiscount: 0, parsedItems: 0, changed: 0, rose: 0, oldestMs: 0, duplicates: 0 };

  // 1) Lê os itens (um por link, mesmo que apareça em mais de uma palavra-chave)
  const parsed = [];
  for (const item of items) {
    if (!stats.sample) stats.sample = `${String(item.itemName || '').slice(0, 50)} (price: ${item.price}, saleprice: ${item.salePrice})`;
    const title = item.itemName;
    const productUrl = item.productUrl || item.linkUrl;
    const regularPrice = parsePrice(item.price);
    const price = parsePrice(item.salePrice) || regularPrice;

    if (!title || !productUrl || !price) continue; // resposta em formato inesperado — pula sem quebrar o resto
    if (seenUrls.has(productUrl)) continue;        // mesmo produto já tratado em outra palavra-chave
    seenUrls.add(productUrl);
    parsed.push({ title, productUrl, price, regularPrice, imageUrl: item.imageUrl || item.image || null });
  }
  stats.parsedItems = parsed.length;
  if (!parsed.length) return { found: 0, withDiscount: 0, stats };

  // 2) Histórico de preços desses links nos últimos 7 dias
  const historyByUrl = new Map(); // url -> { prices: [], lastAt: ms }
  const windowStart = new Date(Date.now() - NETSHOES_HISTORY_DAYS * 864e5).toISOString();
  let historyOk = true;
  for (const part of chunk(parsed.map((c) => c.productUrl), 10)) {
    const { data, error } = await supabaseAdmin
      .from('promotion_price_history')
      .select('product_url, price, checked_at')
      .eq('marketplace_id', marketplaceId)
      .in('product_url', part)
      .gte('checked_at', windowStart);
    if (error) { historyOk = false; stats.historyError = error.message; break; }
    for (const row of data || []) {
      if (!historyByUrl.has(row.product_url)) historyByUrl.set(row.product_url, { prices: [], lastAt: 0 });
      const h = historyByUrl.get(row.product_url);
      h.prices.push(Number(row.price));
      const at = new Date(row.checked_at).getTime();
      h.lastAt = Math.max(h.lastAt, at);
      if (!stats.oldestMs || at < stats.oldestMs) stats.oldestMs = at;
    }
  }

  // 3) Decide quem está em promoção
  const candidates = [];
  const couponCandidates = [];
  let withDiscount = 0;
  for (const c of parsed) {
    const h = historyByUrl.get(c.productUrl);
    // Duas fontes de "preço normal", vale a MAIOR que seja acima do preço atual:
    //  a) o preço "de" que a própria Netshoes informa no feed (price > saleprice);
    //  b) a mediana dos preços que o sistema registrou nos últimos 7 dias.
    // Antes, se o produto já tinha histórico, o preço "de" do feed era IGNORADO — e como o
    // histórico guardava o preço já promocional, a queda sempre dava 0%.
    const feedRef = c.regularPrice && c.regularPrice > c.price ? c.regularPrice : null;
    if (feedRef) stats.withFeedDiscount += 1;
    let historyRef = null;
    if (h && h.prices.length) {
      stats.withHistory += 1;
      const med = median(h.prices);
      if (med > c.price) historyRef = med;
      // diagnóstico: o preço desse produto já mudou alguma vez desde que começamos a registrar?
      if (h.prices.some((p) => Math.abs(p - c.price) >= 0.01)) stats.changed += 1;
      if (med < c.price - 0.01) stats.rose += 1;
    }
    const reference = Math.max(feedRef || 0, historyRef || 0) || null;

    const drop = reference && reference > c.price ? ((reference - c.price) / reference) * 100 : 0;
    if (drop > 0) {
      stats.withSale += 1;
      stats.maxDiscount = Math.max(stats.maxDiscount, drop);
    }
    if (drop <= 0 || drop < NETSHOES_MIN_DROP_PCT) {
      // Sem queda de preço: vê se algum cupom ativo vale para este produto (oferta "produto + cupom").
      if (couponCtx && couponCtx.list.length) {
        const best = bestNetshoesCoupon(couponCtx.list, { title: c.title, price: c.price, category: null });
        if (best) {
          const pct = (best.discount / c.price) * 100;
          if (pct >= NETSHOES_COUPON_MIN_PCT) {
            couponCandidates.push({ ...c, regularPrice: c.price, price: best.finalPrice, discountRate: Number(pct.toFixed(2)), source: 'netshoes_coupon', _pct: pct });
          }
        }
      }
      continue;
    }

    withDiscount += 1;
    candidates.push({ ...c, regularPrice: reference, discountRate: Number(drop.toFixed(2)), source: 'netshoes_rakuten_api' });
  }

  // Ofertas por cupom: as de maior desconto primeiro, respeitando o teto da busca inteira.
  if (couponCandidates.length && couponCtx.left > 0) {
    couponCandidates.sort((a, b) => b._pct - a._pct);
    const take = couponCandidates.slice(0, couponCtx.left);
    couponCtx.left -= take.length;
    couponCtx.deals += take.length;
    withDiscount += take.length;
    candidates.push(...take);
  }

  // 4) Registra o preço de hoje no histórico (só quem não foi registrado nas últimas 6h)
  if (historyOk) {
    const gapMs = NETSHOES_HISTORY_MIN_GAP_HOURS * 36e5;
    const nowMs = Date.now();
    const rows = parsed
      .filter((c) => { const h = historyByUrl.get(c.productUrl); return !h || nowMs - h.lastAt >= gapMs; })
      .map((c) => ({ marketplace_id: marketplaceId, product_url: c.productUrl, price: c.price }));
    if (rows.length) {
      const { error } = await supabaseAdmin.from('promotion_price_history').insert(rows);
      if (error) stats.historyError = error.message;
      else stats.newlyTracked = rows.length;
    }
  }

  // 5) Quais desses links já estão salvos? (candidatos E não candidatos, em blocos de 10 para não estourar a consulta)
  const existingByUrl = new Map();
  for (const part of chunk(parsed.map((c) => c.productUrl), 10)) {
    const { data, error } = await supabaseAdmin
      .from('promotions')
      .select('*')
      .eq('marketplace_id', marketplaceId)
      .in('original_url', part);
    if (error) { if (candidates.length) throw new Error(`banco de dados: ${error.message}`); break; }
    (data || []).forEach((row) => existingByUrl.set(row.original_url, row));
  }

  // Quem já estava no painel e o preço voltou a subir (3% ou mais) = promoção finalizada.
  const candidateUrls = new Set(candidates.map((c) => c.productUrl));
  const endIds = [];
  const stillIds = [];
  for (const c of parsed) {
    if (candidateUrls.has(c.productUrl)) continue;
    const ex = existingByUrl.get(c.productUrl);
    if (!ex) continue;
    if (!ex.ended_at && ex.status !== 'IGNORED' && Number(ex.current_price) > 0 && c.price >= Number(ex.current_price) * 1.03) endIds.push(ex.id);
    else stillIds.push(ex.id);
  }
  if (endIds.length) stats.ended = await markEnded(supabaseAdmin, endIds, 'O preço voltou a subir (a Netshoes não mostra mais a promoção)');
  for (const part of chunk(stillIds, 100)) await supabaseAdmin.from('promotions').update({ last_seen_at: new Date().toISOString() }).in('id', part);

  if (!candidates.length) return { found: 0, withDiscount, stats };
  const revive = await reviveFields(supabaseAdmin);

  const now = new Date().toISOString();
  const toInsert = [];
  const updates = [];

  // Do mais barato para o mais caro: entre anúncios repetidos do mesmo produto, o mais barato entra primeiro.
  candidates.sort((a, b) => a.price - b.price);

  for (const c of candidates) {
    const existing = existingByUrl.get(c.productUrl);
    if (existing) {
      updates.push({ existing, c });
    } else {
      // Mesmo produto (outro vendedor/anúncio) já salvo ou já aceito nesta busca? Descarta.
      if (dedupeCtx && dedupeCtx.index.findSimilar(c.title)) { stats.duplicates += 1; continue; }
      if (dedupeCtx) dedupeCtx.index.add(c.title, { title: c.title, current_price: c.price, original_url: c.productUrl });
      toInsert.push({
        marketplace_id: marketplaceId,
        watch_group_id: group.id,
        matched_keyword: keyword || null,
        title: c.title,
        image_url: c.imageUrl,
        original_url: c.productUrl,
        current_price: c.price,
        previous_price: c.regularPrice,
        discount_rate: c.discountRate,
        source: c.source || 'netshoes_rakuten_api',
        status: 'PENDING',
        last_seen_at: now,
        affiliate_url: netshoesClient.buildAffiliateLink(publisherId, mid, c.productUrl),
        affiliate_url_added_at: now,
      });
    }
  }

  if (toInsert.length) {
    const { error } = await insertPromotions(toInsert);
    if (error) throw new Error(`banco de dados: ${error.message}`);
  }

  for (const part of chunk(updates, 10)) {
    await Promise.all(part.map(({ existing, c }) => supabaseAdmin
      .from('promotions')
      .update({
        current_price: c.price,
        previous_price: c.regularPrice,
        discount_rate: c.discountRate,
        source: c.source || 'netshoes_rakuten_api',
        watch_group_id: existing.watch_group_id || group.id,
        ...keywordPatch(existing, keyword),
        ...revive,
        last_seen_at: now,
        // Refaz o link de afiliado (corrige links antigos gerados com ID errado), exceto os que você já marcou como afiliados.
        ...(existing.status === 'AFFILIATED' ? {} : { affiliate_url: netshoesClient.buildAffiliateLink(publisherId, mid, c.productUrl) }),
      })
      .eq('id', existing.id)));
  }

  return { found: toInsert.length, withDiscount, stats };
}

// ---------------- Shopee ----------------

async function scanShopee(req, res) {
  try {
    const startedAt = Date.now();
    const { data: marketplace } = await supabaseAdmin
      .from('marketplaces')
      .select('id')
      .eq('slug', 'shopee')
      .single();

    const { data: creds } = await supabaseAdmin
      .from('marketplace_credentials')
      .select('client_id, client_secret')
      .eq('marketplace_id', marketplace.id)
      .maybeSingle();

    if (!creds?.client_id || !creds?.client_secret) {
      res.status(400).json({ error: 'Credenciais da Shopee não cadastradas. Vá em /marketplaces.html.' });
      return;
    }

    const { data: allGroups } = await supabaseAdmin.from('watch_groups').select('*');
    const groupsParam = getGroupsParam(req);
    const selectedRows = groupsParam ? (allGroups || []).filter((g) => groupsParam.includes(g.id)) : allGroups;
    // Só entram grupos configurados para rodar na Shopee (e, se o painel mandou um lote, só as palavras do lote).
    const groups = filterGroupKeywords(mergeGroupsByName((selectedRows || []).filter((g) => groupRunsOn(g, 'shopee'))), getKeywordsParam(req));

    // Produtos já salvos nos últimos 14 dias: a Shopee devolve o MESMO produto em vários anúncios
    // (um por vendedor, cada um com link diferente) — comparar só o link não pega isso.
    const recent = await loadRecentIndex(supabaseAdmin, marketplace.id);
    const dedupeCtx = { index: recent.index };

    let found = 0;
    let skipped = 0;
    const errors = [];
    const seenUrls = new Set();
    const totals = { checked: 0, updated: 0, ended: 0, listedOnly: 0, withHistory: 0, trackedNow: 0, maxDrop: 0, changed: 0, duplicates: 0, historyError: null };

    // Uma tarefa por palavra-chave (cada palavra é buscada uma única vez, mesmo que esteja em dois grupos).
    // Antes as palavras eram buscadas UMA POR VEZ, em fila, e o limite de tempo cortava as últimas —
    // por isso marcar tudo trazia bem menos produtos do que buscar palavra por palavra.
    const tasks = [];
    const seenKeywords = new Set();
    for (const group of groups) {
      for (const keyword of group.keywords) {
        const key = normKey(keyword);
        if (seenKeywords.has(key)) continue;
        seenKeywords.add(key);
        tasks.push({ group, keyword });
      }
    }
    shuffle(tasks);

    const skippedKeywords = [];
    let done = 0;
    let nextTask = 0;
    async function worker() {
      while (nextTask < tasks.length) {
        const task = tasks[nextTask++];
        if (Date.now() - startedAt > SCAN_BUDGET_MS) { skipped += 1; skippedKeywords.push(task.keyword); continue; }
        try {
          const sortType = SHOPEE_SORT_ROTATION[Math.floor(Math.random() * SHOPEE_SORT_ROTATION.length)];
          const page = 1 + Math.floor(Math.random() * 3);
          let offers;
          try {
            offers = await searchProductOffers(creds.client_id, creds.client_secret, task.keyword, { limit: SHOPEE_PER_KEYWORD_LIMIT, sortType, page });
          } catch (firstErr) {
            // A Shopee limita pedidos simultâneos: se reclamou de limite/frequência, espera um pouco e tenta uma vez mais.
            if (!/rate|limit|frequen|too many|429|10030|10020/i.test(String(firstErr.message))) throw firstErr;
            await new Promise((r) => setTimeout(r, 1500));
            offers = await searchProductOffers(creds.client_id, creds.client_secret, task.keyword, { limit: SHOPEE_PER_KEYWORD_LIMIT, sortType, page });
          }
          done += 1;
          const r = await processShopeeOffers(offers, marketplace.id, task.group, task.keyword, creds, seenUrls, dedupeCtx);
          found += r.found;
          totals.updated += r.updated;
          totals.ended += r.ended || 0;
          totals.checked += r.checked;
          totals.listedOnly += r.listedOnly;
          totals.withHistory += r.withHistory;
          totals.trackedNow += r.trackedNow;
          totals.changed += r.changed;
          totals.duplicates += r.duplicates;
          totals.maxDrop = Math.max(totals.maxDrop, r.maxDrop);
          if (!totals.historyError && r.historyError) totals.historyError = r.historyError;
        } catch (err) {
          errors.push(`${task.group.name} / "${task.keyword}": ${err.message}`);
          await supabaseAdmin.from('integration_logs').insert({
            marketplace_id: marketplace.id,
            level: 'error',
            message: `Falha ao buscar ofertas Shopee para "${task.keyword}" (grupo ${task.group.name}): ${err.message}`,
          });
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(SHOPEE_CONCURRENCY, tasks.length) }, worker));

    // Limpeza: histórico com mais de 30 dias não serve para nada (a comparação usa 7).
    if (!totals.historyError) {
      const keepSince = new Date(Date.now() - NETSHOES_HISTORY_KEEP_DAYS * 864e5).toISOString();
      await supabaseAdmin.from('promotion_price_history').delete().eq('marketplace_id', marketplace.id).lt('checked_at', keepSince);
    }

    // Promoções que a busca não vê há dias viram "finalizadas" (só se esta busca realmente leu produtos).
    const swept = done > 0 ? await sweepStale(supabaseAdmin, marketplace.id) : 0;

    const parts = [];
    if (totals.ended + swept > 0) parts.push(`${totals.ended + swept} promoção(ões) marcada(s) como finalizada(s).`);
    if (found === 0 && totals.updated > 0) {
      parts.push(`Nenhuma promoção nova; ${totals.updated} já existente(s) no painel foi(ram) atualizada(s) com o preço e o desconto de agora.`);
    } else if (found === 0 && totals.checked > 0) {
      parts.push(`A Shopee devolveu ${totals.checked} produto(s), mas nenhum caiu de preço de verdade (queda mínima de ${SHOPEE_MIN_DROP_PCT}% contra o que já vi nos últimos ${NETSHOES_HISTORY_DAYS} dias)${SHOPEE_ACCEPT_LISTED_DISCOUNT ? ` nem tinha desconto de tabela de pelo menos ${SHOPEE_LISTED_MIN_PCT}%` : `. Em ${totals.listedOnly} havia só "desconto" de preço de tabela, que a Shopee informa sem prova de promoção, e por isso foram ignorados`}. ${totals.trackedNow} passaram a ser acompanhados agora e ${totals.withHistory} já tinham histórico (${totals.changed} com preço diferente do histórico). Rode a busca de novo nos próximos dias.`);
    }
    if (totals.duplicates) parts.push(`${totals.duplicates} produto(s) repetido(s) (mesmo produto vendido por outro vendedor) foram descartados.`);
    if (totals.historyError) parts.push(`Histórico de preços indisponível (${totals.historyError}): sem ele não dá para provar queda de preço, então nada foi salvo como promoção.`);
    if (skipped) parts.push(`${skipped} palavra(s)-chave ficaram para a próxima busca (limite de tempo).`);

    res.status(200).json({
      ok: true,
      groupsSearched: (groups || []).length,
      keywordsSearched: done,
      skippedKeywords,
      endedPromotions: totals.ended + swept,
      productsChecked: totals.checked,
      promotionsFound: found,
      errors,
      note: parts.length ? parts.join(' ') : undefined,
    });
  } catch (err) {
    res.status(500).json({ error: `Erro no servidor: ${err.message}` });
  }
}

// Checa se o título do produto realmente tem a ver com a palavra-chave buscada.
// A busca da Shopee é por relevância ampla — alguns vendedores colocam palavras
// populares no título só pra aparecer em mais buscas ("keyword stuffing"). Isso
// descarta o caso óbvio de vazamento (ex: produto de cozinha aparecendo na
// busca de "corrida"), sem precisar de um filtro perfeito.
function foldText(value) {
  return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

function titleMatchesKeyword(title, keyword) {
  const stopWords = new Set(['de', 'da', 'do', 'das', 'dos', 'e', 'com', 'para', 'em', 'a', 'o']);
  // Sem acento nos dois lados: "calça" na palavra-chave também casa com "Calca" no título (antes era descartado).
  const words = foldText(keyword)
    .split(/[\s,]+/)
    .filter((w) => w.length > 2 && !stopWords.has(w));
  if (words.length === 0) return true; // palavra-chave só com termos curtos — não filtra
  const titleLower = foldText(title);
  return words.some((w) => titleLower.includes(w));
}

// Processa as ofertas de uma palavra-chave em lote. Regra de promoção (igual à da Netshoes):
//   preço normal = mediana dos preços que o sistema registrou nos últimos 7 dias
//   é promoção quando o preço atual está abaixo dele em pelo menos SHOPEE_MIN_DROP_PCT.
// O priceDiscountRate da Shopee (preço de tabela) NÃO conta como prova — ver comentário no topo do arquivo.
async function processShopeeOffers(offers, marketplaceId, group, keyword, creds, seenUrls, dedupeCtx) {
  const stats = { found: 0, updated: 0, ended: 0, checked: 0, listedOnly: 0, withHistory: 0, trackedNow: 0, maxDrop: 0, changed: 0, duplicates: 0, historyError: null };

  // 1) Lê as ofertas (descarta título sem relação com a busca e links repetidos)
  const parsed = [];
  for (const offer of offers) {
    if (!titleMatchesKeyword(offer.productName || '', keyword)) continue;
    const productUrl = offer.productLink || offer.offerLink;
    const price = parsePrice(offer.priceMin);
    if (!productUrl || !price || !offer.productName) continue;
    if (seenUrls.has(productUrl)) continue;
    seenUrls.add(productUrl);
    parsed.push({
      title: offer.productName,
      productUrl,
      price,
      listedRate: Number(offer.priceDiscountRate) || 0,
      imageUrl: offer.imageUrl || null,
      sales: Number.isFinite(Number(offer.sales)) && offer.sales != null ? Math.round(Number(offer.sales)) : null,
      rating: Number.isFinite(Number(offer.ratingStar)) && offer.ratingStar != null && Number(offer.ratingStar) > 0 ? Number(offer.ratingStar) : null,
      commission: Number.isFinite(Number(offer.commissionRate)) && offer.commissionRate != null ? (Number(offer.commissionRate) <= 1 ? Number(offer.commissionRate) * 100 : Number(offer.commissionRate)) : null,
      shop: offer.shopName || null,
    });
  }
  stats.checked = parsed.length;
  if (!parsed.length) return stats;

  // 2) Histórico de preços desses links nos últimos 7 dias
  const historyByUrl = new Map();
  const windowStart = new Date(Date.now() - NETSHOES_HISTORY_DAYS * 864e5).toISOString();
  let historyOk = true;
  for (const part of chunk(parsed.map((c) => c.productUrl), 10)) {
    const { data, error } = await supabaseAdmin
      .from('promotion_price_history')
      .select('product_url, price, checked_at')
      .eq('marketplace_id', marketplaceId)
      .in('product_url', part)
      .gte('checked_at', windowStart);
    if (error) { historyOk = false; stats.historyError = error.message; break; }
    for (const row of data || []) {
      if (!historyByUrl.has(row.product_url)) historyByUrl.set(row.product_url, { prices: [], lastAt: 0 });
      const h = historyByUrl.get(row.product_url);
      h.prices.push(Number(row.price));
      h.lastAt = Math.max(h.lastAt, new Date(row.checked_at).getTime());
    }
  }

  // 3) Decide quem caiu de preço de verdade
  const candidates = [];
  for (const c of parsed) {
    const h = historyByUrl.get(c.productUrl);
    let reference = null;
    let source = 'shopee_affiliate_api';
    if (h && h.prices.length) {
      stats.withHistory += 1;
      const med = median(h.prices);
      if (med > c.price) reference = med;
      if (h.prices.some((p) => Math.abs(p - c.price) >= 0.01)) stats.changed += 1;
    }
    let drop = reference ? ((reference - c.price) / reference) * 100 : 0;

    if (drop < SHOPEE_MIN_DROP_PCT) {
      // Sem queda comprovada. Só aceita o "desconto de tabela" se o dono ligou essa opção.
      if (c.listedRate >= MIN_DISCOUNT_PCT) stats.listedOnly += 1;
      if (SHOPEE_ACCEPT_LISTED_DISCOUNT && c.listedRate >= SHOPEE_LISTED_MIN_PCT && c.listedRate <= SHOPEE_LISTED_MAX_PCT) {
        reference = Number((c.price / (1 - c.listedRate / 100)).toFixed(2));
        drop = c.listedRate;
        source = 'shopee_listed_price';
      } else {
        continue;
      }
    }
    stats.maxDrop = Math.max(stats.maxDrop, drop);
    candidates.push({ ...c, previousPrice: reference, discountRate: Number(drop.toFixed(2)), source });
  }

  // 4) Registra o preço de hoje no histórico (só quem não foi registrado nas últimas 6h)
  if (historyOk) {
    const gapMs = NETSHOES_HISTORY_MIN_GAP_HOURS * 36e5;
    const nowMs = Date.now();
    const rows = parsed
      .filter((c) => { const h = historyByUrl.get(c.productUrl); return !h || nowMs - h.lastAt >= gapMs; })
      .map((c) => ({ marketplace_id: marketplaceId, product_url: c.productUrl, price: c.price }));
    if (rows.length) {
      const { error } = await supabaseAdmin.from('promotion_price_history').insert(rows);
      if (error) stats.historyError = error.message;
      else stats.trackedNow = rows.length;
    }
  }
  // 5) Quais desses links já estão salvos? (candidatos E não candidatos: quem já estava no painel e deixou de ser promoção é finalizado)
  const existingByUrl = new Map();
  for (const part of chunk(parsed.map((c) => c.productUrl), 10)) {
    const { data, error } = await supabaseAdmin
      .from('promotions')
      .select('*')
      .eq('marketplace_id', marketplaceId)
      .in('original_url', part);
    if (error) { if (candidates.length) throw new Error(`banco de dados: ${error.message}`); break; }
    (data || []).forEach((row) => existingByUrl.set(row.original_url, row));
  }

  // Preço voltou a subir (3% ou mais acima do preço salvo na promoção) = promoção finalizada.
  const candidateUrls = new Set(candidates.map((c) => c.productUrl));
  const endIds = [];
  for (const c of parsed) {
    if (candidateUrls.has(c.productUrl)) continue;
    const ex = existingByUrl.get(c.productUrl);
    if (ex && !ex.ended_at && ex.status !== 'IGNORED' && Number(ex.current_price) > 0 && c.price >= Number(ex.current_price) * 1.03) endIds.push(ex.id);
  }
  if (endIds.length) stats.ended = await markEnded(supabaseAdmin, endIds, 'O preço voltou a subir (a Shopee não mostra mais a promoção)');
  // Quem ainda aparece (mesmo sem queda nova) continua "visto hoje": a varredura de promoções velhas usa isso.
  const stillIds = parsed.map((c) => existingByUrl.get(c.productUrl)).filter((e) => e && !endIds.includes(e.id) && !candidateUrls.has(e.original_url)).map((e) => e.id);
  if (stillIds.length) {
    for (const part of chunk(stillIds, 100)) await supabaseAdmin.from('promotions').update({ last_seen_at: new Date().toISOString() }).in('id', part);
  }
  if (!candidates.length) return stats;
  const revive = await reviveFields(supabaseAdmin);
  const hasMeta = await metaSupported(supabaseAdmin);
  const metaOf = (c) => (hasMeta ? { sales: c.sales ?? null, rating: c.rating ?? null, commission_rate: c.commission ?? null, shop_name: c.shop ?? null } : {});

  const now = new Date().toISOString();
  // Do mais barato para o mais caro: entre anúncios repetidos do mesmo produto, o mais barato entra primeiro.
  candidates.sort((a, b) => a.price - b.price);
  for (const c of candidates) {
    const existing = existingByUrl.get(c.productUrl);
    if (existing) {
      await supabaseAdmin
        .from('promotions')
        .update({
          current_price: c.price,
          previous_price: c.previousPrice,
          discount_rate: c.discountRate,
          source: c.source,
          watch_group_id: existing.watch_group_id || group.id,
          ...keywordPatch(existing, keyword),
          ...revive,
          ...metaOf(c),
          last_seen_at: now,
        })
        .eq('id', existing.id);
      stats.updated += 1;
      continue;
    }

    // Mesmo produto (outro vendedor/anúncio) já salvo ou já aceito nesta busca? Descarta.
    // (checa e registra no mesmo trecho, sem esperar nada no meio — assim duas buscas simultâneas não passam juntas)
    if (dedupeCtx && dedupeCtx.index.findSimilar(c.title)) { stats.duplicates += 1; continue; }
    if (dedupeCtx) dedupeCtx.index.add(c.title, { title: c.title, current_price: c.price, original_url: c.productUrl });

    let affiliateUrl = null;
    try {
      affiliateUrl = await generateShortLink(creds.client_id, creds.client_secret, c.productUrl, group.name);
    } catch (err) {
      await supabaseAdmin.from('integration_logs').insert({
        marketplace_id: marketplaceId,
        level: 'warn',
        message: `Oferta encontrada mas falhou ao gerar link de afiliado (${c.title.slice(0, 60)}): ${err.message}`,
      });
    }

    const { error, duplicate } = await insertPromotions({
      marketplace_id: marketplaceId,
      watch_group_id: group.id,
      matched_keyword: keyword || null,
      title: c.title,
      image_url: c.imageUrl,
      original_url: c.productUrl,
      current_price: c.price,
      previous_price: c.previousPrice,
      discount_rate: c.discountRate,
      source: c.source,
      status: 'PENDING',
      last_seen_at: now,
      affiliate_url: affiliateUrl,
      affiliate_url_added_at: affiliateUrl ? now : null,
      ...metaOf(c),
    });
    if (error) throw new Error(`banco de dados: ${error.message}`);
    if (!duplicate) stats.found += 1;
  }
  return stats;
}
