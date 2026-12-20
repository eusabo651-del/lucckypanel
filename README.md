# LucckyPanel

Este repositório mantém a interface e as funções existentes do LucckyPanel. A persistência de licenças foi centralizada na API Purpou informada; não há fallback para as coleções MockAPI antigas nem divisão de keys entre provedores. Nenhuma licença foi copiada, alterada ou excluída durante esta integração.

## Antes de implantar

Faça backup privado das coleções antigas do painel antes de trocar o backend. O projeto anterior tinha URLs MockAPI distintas nos caminhos de produção e desenvolvimento. Esta alteração deixa ambos os caminhos usando exclusivamente Purpou, mas **não migra automaticamente** registros das coleções antigas. As keys antigas continuarão nos respectivos serviços até uma migração separada, revisada e autorizada.

A API configurada deve fornecer:

- `GET /licencas`, retornando a coleção como array;
- `POST /api/import`, autenticado por `x-api-key`, aceitando de 1 a 100 registros, fazendo upsert pela key e confirmando `success`, `count` e `items`;
- `PATCH /licencas/:id` e `DELETE /licencas/:id`, autenticados por `x-api-key`;
- `POST /api/delete-batch`, autenticado por `x-api-key` e transacional/atômico, aceitando até 1.000 IDs e confirmando `success` e `count`.

O contrato `/api/delete-batch` não foi confirmado como implantado na API Discloud. Sem essa rota, a exclusão total administrativa e a limpeza automática retornam erro e **não** tentam apagar IDs em sequência. Configure/valide primeiro a rota no serviço Purpou. Não ative a limpeza antes de confirmar a exclusão atômica.

A URL Purpou fornecida é a mesma usada pela referência CLEAN SENSI consultada nesta integração. Para evitar que os painéis listem ou apaguem as keys um do outro caso compartilhem a coleção, este painel só autentica, lista, altera, reseta e limpa keys com prefixo `LUCK-`. Keys com outros prefixos não aparecem no LucckyPanel. Não remova esse escopo sem confirmar que a coleção é exclusiva deste painel.

## Variáveis de ambiente

Configure variáveis privadas no projeto Vercel, para o ambiente Production (e Preview/Development se aplicável). Os segredos ficam somente no servidor; não crie variáveis `VITE_*` ou `NEXT_PUBLIC_*` com tokens.

| Variável | Onde configurar | Valor/uso |
|---|---|---|
| `LICENSES_API_URL` | Vercel, backend | `https://purpouwebdevdiscldcl.discloud.dev/licencas` (também é o padrão no código). |
| `CLEAN_SENSI_SYNC_TOKEN` | Vercel e serviço Purpou/Discloud | O mesmo segredo privado nos dois lados. O painel envia-o em `x-api-key` somente para escritas. Na API, use o nome que o middleware autenticador realmente lê, mantendo o mesmo valor. |
| `RBXIS_ADMIN_KEY` | Vercel, backend | Chave de login administrativo atual. Preserve a existente; se já está configurada no projeto, não a substitua. O código mantém `LUCKADMIN00` como fallback legado quando a variável não existe. |
| `RBXIS_SESSION_SECRET` | Vercel, backend | Segredo de assinatura dos cookies/sessões. Preserve o valor do painel existente; não publique nem troque sem planejar a invalidação de sessões. |
| `CRON_SECRET` | Vercel, backend | Segredo privado usado para autenticar a rota agendada. Preserve o valor existente, se houver. |
| `EXPIRED_LICENSE_CLEANUP_ENABLED` | Vercel, backend | Deixe ausente ou `false` inicialmente. Configure `true` somente depois de validar o endpoint autenticado `/api/delete-batch` e de autorizar a limpeza de expiradas nesta coleção. |
| `DISCORD_ADMIN_LOGIN_WEBHOOK` | Vercel, opcional | Webhook existente para notificação de tentativas de login administrativo inválidas. Preserve o valor privado se já estiver em uso. |

O arquivo `.env.example` mostra os nomes sem conter credenciais. Não publique valores reais no GitHub, em issues, no frontend, em logs ou em mensagens.

## Implantação

1. Faça backup privado das coleções atuais do LucckyPanel e do banco/código da API Purpou. Não copie keys para outra coleção até revisar origem, duplicatas e capacidade.
2. Na API Purpou/Discloud, confirme o header `x-api-key` para todas as escritas. Implemente e teste, sem dados de clientes, a exclusão atômica `POST /api/delete-batch`. O serviço deve fazer rollback em falha e confirmar a quantidade processada. Não altere o token em código.
3. Configure as variáveis na Vercel usando os mesmos valores privados já existentes para `RBXIS_ADMIN_KEY`, `RBXIS_SESSION_SECRET` e `CRON_SECRET`. Configure `LICENSES_API_URL` e o token de integração compartilhado.
4. Faça deploy do branch `main` do repositório. O push ao GitHub só atualiza a Vercel automaticamente se o projeto estiver conectado a este repositório/branch.
5. Teste login de usuário/admin, geração e atualização de key, vínculo/reset de dispositivo, histórico/favoritos e exclusão individual. Para confirmar importação, use primeiro dados de teste autorizados e remova-os individualmente depois.
6. A rota agendada está programada para uma vez por dia às **03:00 UTC**. A limpeza permanece desligada enquanto `EXPIRED_LICENSE_CLEANUP_ENABLED` não for `true`. Ative-a apenas depois de confirmar a implementação atômica de exclusão e revisar quais registros serão considerados expirados.

## Dados de licença e limites

Os campos preservados são `id`, `key`, `username`, `used`, `device`, `expire`, `type`, `createdAt`, `activatedAt`, `expiresAt`, `status`, `onlineAt` e `history`. Timestamps permanecem em Unix seconds; estados reconhecidos: `active`, `revoked` e `blocked`. O painel aceita até 1.000 keys e envia criações/importações em lotes de no máximo 100. Planos permanentes não expiram; planos temporários contam a partir da ativação. A limpeza automática só usa `expiresAt` ou um `activatedAt` confiável; registros ambíguos sem esses campos não são excluídos automaticamente.

## Desenvolvimento e validação

```bash
pnpm install --frozen-lockfile
pnpm dev
```

```bash
pnpm check
pnpm test
pnpm build
```

Os testes usam respostas simuladas e não fazem escritas na API de produção.
