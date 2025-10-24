// src/server.js
const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../.env") });

const express = require("express");
const crypto = require("crypto");
const axios = require("axios");

const app = express();
const port = process.env.PORT || 3000;

const APP_ID = process.env.SHOPEE_APP_ID;
const SECRET = process.env.SHOPEE_APP_SECRET;
const GQL_URL = "https://open-api.affiliate.shopee.com.br/graphql";

function sha256(str) {
  return crypto.createHash("sha256").update(str).digest("hex");
}
function pctFromRate(x) {
  if (x === undefined || x === null || x === "") return null;
  const n = Number(x);
  if (!isFinite(n)) return null;
  return n <= 1 ? n * 100 : n; // "0.12" -> 12 ; "12" -> 12
}

app.get("/offers", async (req, res) => {
  try {
    // Parâmetros de Filtro/Paginação
    const keyword = req.query.keyword?.trim() || null;
    const page = Number(req.query.page || 1);
    const limit = Number(req.query.limit || 50); // Filtros mínimos (AGORA COM PADRÃO ZERO)

    const minDiscount = Number(req.query.minDiscount || 0);
    const minCommission = Number(req.query.minCommission || 0);
    const minSales = Number(req.query.minSales || 0); // Pesos do score (ajuste à vontade)

    const wSales = Number(req.query.wSales || 0.45);
    const wComm = Number(req.query.wComm || 0.35);
    const wDisc = Number(req.query.wDisc || 0.15);
    const wRate = Number(req.query.wRate || 0.05); // Você pode alternar o sort da Shopee aqui (2=maior comissão, 4=mais vendidos, 1=recentes)

    const sortType = Number(req.query.sortType || 4);

    const useKeywordFilter = !!keyword;

    // Constrói a declaração da variável $keyword na query principal (opcional)
    const keywordVarDecl = useKeywordFilter ? "$keyword:String," : "";

    // Constrói a string do parâmetro keyword no corpo do productOfferV2 (opcional)
    const keywordParam = useKeywordFilter ? "keyword:$keyword," : "";

    const query = `
      query GetProductOfferV2(
        ${keywordVarDecl}
        $sortType: Int!,
        $page: Int!,
        $limit: Int!
      ) {
        productOfferV2(
          ${keywordParam}
          sortType: $sortType,
          page: $page,
          limit: $limit
        ) {
          nodes {
            productName
            itemId
            sales
            ratingStar
            commissionRate
            sellerCommissionRate
            shopeeCommissionRate
            price
            priceMin
            priceMax
            priceDiscountRate
            offerLink
            productLink
            imageUrl
          }
          pageInfo {
            page
            limit
            hasNextPage
          }
        }
      }
    `;
    const variables = {
      // Incluído apenas se for usado, senão JSON.stringify omite
      keyword: useKeywordFilter ? keyword : undefined,
      sortType,
      page,
      limit,
    };

    const body = JSON.stringify({ query, variables });

    const ts = Math.floor(Date.now() / 1000).toString();
    const signature = sha256(APP_ID + ts + body + SECRET);
    const Authorization = `SHA256 Credential=${APP_ID}, Timestamp=${ts}, Signature=${signature}`;

    const resp = await axios.post(GQL_URL, body, {
      headers: {
        "Content-Type": "application/json",
        "Accept-Encoding": "identity",
        Authorization,
      },
      timeout: 12000,
    });

    if (resp.data?.errors?.length) {
      return res
        .status(400)
        .json({ error: true, graphQLErrors: resp.data.errors });
    }
    const conn = resp.data?.data?.productOfferV2; // Proteção contra nodes nulos
    const nodes = Array.isArray(conn?.nodes) ? conn.nodes.filter((n) => n) : []; // Normaliza + métricas

    const enriched = nodes.map((p) => {
      const priceMin = p.priceMin ?? p.price ?? null;
      const priceMax = p.priceMax ?? null;

      const nPriceMin = Number(priceMin || 0);
      const nPriceMax = Number(priceMax || 0); // desconto

      let discountPct = null;
      // Calcula desconto APENAS se oldPrice for maior que priceMin
      if (nPriceMax > nPriceMin && nPriceMin > 0) {
        discountPct = Math.round((1 - nPriceMin / nPriceMax) * 100);
      } else if (p.priceDiscountRate != null) {
        const d = Number(p.priceDiscountRate);
        // Usa o desconto fornecido pela Shopee apenas se o preço não for igual
        if (nPriceMin < nPriceMax) {
          discountPct = isFinite(d) ? Math.round(d <= 1 ? d * 100 : d) : null;
        }
      } // comissão

      let commissionPct = pctFromRate(p.commissionRate);
      if (commissionPct == null) {
        const s = pctFromRate(p.sellerCommissionRate) || 0;
        const sh = pctFromRate(p.shopeeCommissionRate) || 0;
        commissionPct = s + sh;
      }

      const rating = Number(p.ratingStar || 0); // 0..5
      const sales = Number(p.sales || 0); // score (log nas vendas p/ não estourar)

      const score =
        wSales * Math.log1p(Math.max(0, sales)) +
        wComm * (commissionPct || 0) +
        wDisc * (discountPct || 0) +
        wRate * (rating * 20); // 5★ ~ 100

      return {
        id: p.itemId,
        title: p.productName,
        price: nPriceMin,
        oldPrice: nPriceMax > 0 ? nPriceMax : null,
        discount: discountPct,
        imageUrl: p.imageUrl || null,
        offerLink: p.offerLink || p.productLink || null,
        metrics: {
          sales,
          rating,
          commissionPct,
        },
        score,
      };
    }); // Filtros mínimos

    const filtered = enriched.filter(
      (
        x // NOVO FILTRO: Garante que o preço atual é menor que o preço original (desconto real)
      ) =>
        x.price < (x.oldPrice || 0) && // Filtros de Sales, Commission e Discount (com valores padrão zero)
        x.metrics.sales >= minSales &&
        (x.metrics.commissionPct || 0) >= minCommission &&
        (x.discount || 0) >= minDiscount &&
        x.offerLink
    ); // Ordena por score

    const ranked = filtered.sort((a, b) => b.score - a.score); // Limita retorno (p/ n8n ficar leve)

    const top = ranked.slice(0, limit); // Resposta "amigável" pro n8n

    const offers = top.map((o) => ({
      title: o.title,
      price: o.price,
      oldPrice: o.oldPrice,
      discount: o.discount,
      imageUrl: o.imageUrl,
      offerLink: o.offerLink, // opcional: debug
      score: Number(o.score.toFixed(2)),
      sales: o.metrics.sales,
      rating: o.metrics.rating,
      commissionPct: Number((o.metrics.commissionPct || 0).toFixed(2)),
    }));

    return res.json({
      keyword, // <--- Adicionado na resposta
      offers,
      pageInfo: conn?.pageInfo || null,
      applied: {
        keyword,
        sortType,
        page,
        limit,
        minDiscount,
        minCommission,
        minSales,
        weights: { wSales, wComm, wDisc, wRate },
      },
    });
  } catch (err) {
    console.error("ERR /offers:", err?.response?.data || err);
    return res.status(500).json({
      error: true,
      message: err.message,
      details: err?.response?.data || null,
    });
  }
});

app.listen(port, () => console.log(`✅ API on http://localhost:${port}`));
