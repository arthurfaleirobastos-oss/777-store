# 777 Loja

App de estoque e vendas, com interface em HTML e API Hono publicada na Vercel.

## Arquivos principais

- `public/index.html`: telas de estoque, clientes, vendas e resumo.
- `server.ts`: API do app e sincronização com Neon.
- `data/initial-rows.js`: vazio de propósito; os dados da loja ficam no Neon, não no código público.

## Desenvolvimento e publicação

```powershell
npm install
vercel link
vercel env pull .env.local --environment=development
vercel dev
```

Para publicar em produção:

```powershell
vercel --prod
```

Não inclua `.env.local`, tokens ou outros arquivos de ambiente no repositório. Eles são ignorados pelo `.gitignore`.

