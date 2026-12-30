# Aurora TUI

> Plan from this document. Each slice below carries its own shape - copy it, do not re-derive it.
> Status: confirmed by comandante, 2026-12-29

## Situation

- Project: in active construction
- Decision: committed by comandante, 2026-12-29, neste discovery (pivô de plugin dentro do Pi Roam para monorepo limpo com TUI em OpenTUI + daemon local pronto para cliente Mobile na Fase 2)
- In flight: aproveita como precedente a arquitetura de servidor modular, fronteiras de propriedade, SSE com replay/resync, concessões de efeito, entrega de PR e lint FSD/tokens do `pantheon-v2`, o domínio de fix-loop, redação de segredos e Kanban com `Blocked` derivado do `aurora-ex-01`, e o modelo de `config.toml` + sincronização de temas com Omarchy do `tuios`; permanecem fora e congelados os plugins Pi Roam da Onda 2A do `aurora-ex-01` e o cliente web legado do `pantheon-v2`
- At stake: expensive — define o contrato entre daemon e clientes (TUI hoje, Mobile na Fase 2), o modelo de persistência, a fronteira de segurança sobre repositórios e o runtime do novo monorepo

## Problem

O comandante opera o desenvolvimento diário no terminal e hoje divide o trabalho entre três superfícies desconectadas: TUIOS + Pi CLI para sessões de código, navegador no Pi Roam para tentar visualizar board/cockpit e Orca para aprovações no telefone. Dentro do Pi Roam, cercas de chrome, atalhos globais e escopos de página impediram a operação 100% teclado e a personalização livre de layout e temas. O custo diário não foi instrumentado em minutos; pelo relato direto do comandante, o atrito recorrente de alternar ferramentas e perder o fluxo de teclado travou a adoção do Aurora no trabalho real. Sem uma interface única no terminal que una sessões multi-modelo e a fila de gates da fábrica — rodando sobre um daemon durável pronto para o celular — o projeto não sai do modo experimento e a Fase 2 Mobile não tem sobre o que acoplar.

## Success

- Worked if: em até 14 dias após a V1 utilizável, o comandante operar sessões multi-modelo e gates da fábrica diariamente pelo Aurora TUI sem voltar ao TUIOS + Pi CLI nem ao navegador do Pi Roam
- Going wrong: nos primeiros 3 dias de uso real, o comandante escapar para TUIOS/Pi CLI por flicker, conflito de atalho, travamento de teclado ou perda de contexto ao fechar e reabrir o terminal
- Review: 14 dias após o primeiro dia de uso diário — comandante avalia se avança para a Fase 2 (Mobile sobre o mesmo daemon) ou ajusta ergonomia da TUI

## Boundary

In: monorepo limpo com Turborepo e Bun; daemon local em segundo plano com HTTP + SSE e SQLite; cliente TUI em OpenTUI/React organizado em Feature-Sliced Design (layout de 3 colunas recolhíveis, 100% teclado com which-key e Command Bar fuzzy); sessões multi-modelo sobre Pi / Pi Durable; fila unificada de aprovações e gates na barra direita (estilo Needs You); board Kanban com `Blocked` derivado, fix-loop do Motor (2 rodadas + pausa `awaiting_decision` com PR `--draft`) e entrega de PR com autoridade de merge; configuração `config.toml` com hot-reload seguro e temas customizáveis sincronizados com o Omarchy; visualizador de cotas (`ProviderQuota`) e de artefatos (planos, reviews, ADRs, diffs).

Out:
- Cliente Mobile Web/PWA, exposição Tailscale Serve e Web Push — Fase 2; entra depois sobre os mesmos contratos HTTP + SSE e a mesma fila `ApprovalQueue` deste daemon.
- Emulador de terminal PTY embutido (multiplexador estilo TUIOS/tmux) — shell e `$EDITOR` (`nvim`) seguem no terminal/Hyprland do usuário, com abertura externa em 1 tecla.
- `Aurora Graph`, `Aurora Blueprint`, Generative UI multi-superfície (usando `TML` do `tuios` como referência declarativa para TUI + Web/Mobile) e bots autônomos com agendamentos/conectores MCP — roadmap pós-V1 sobre o mesmo daemon.
- App Store de plugins de terceiros e editor web `code-server` — fora do escopo V1.
- Multiusuário / multi-tenant — produto single-owner local; sem gestão de equipes ou papéis organizacionais.

Unchanged:
- Repositório `aurora-ex-01` e branch pausada da Onda 2A — ficam preservados como referência histórica sem receber novas alterações desta V1.
- Repositórios `pantheon` e `pantheon-v2` — servem apenas como fonte de portabilidade de padrões e código provado, sem mutação neles.
- Bots e automações do Orca em execução na máquina — não são tocados pelo Aurora.

## Prior art

- Separação estrita entre daemon durável (HTTP + SSE com cursor `seq` e resync) e clientes finos (usada no `pantheon-v2` e no Kiro Crew) — adotamos, porque garante sobrevivência ao fechar a TUI e viabiliza a Fase 2 Mobile sem reescrever domínio.
- Registro único de escritor por tabela + fronteira única de efeito para mutações em repositório e merge de PR (provados no `pantheon-v2`) — adotamos, evitando corrupção de estado por escrita paralela e bloqueando merges sem autorização vinculada ao `headSha` (Key decisions 2 e 3).
- Recarga ao vivo de `config.toml` mantendo o estado válido anterior em caso de erro + semântica de três estados em keybinds (`default` / `[]` / custom) + sincronização de tema com Omarchy (vistos no `tuios`) — adotamos, simplificando a sincronização via template direto do Omarchy para evitar scripts que reescrevem o arquivo do usuário (Key decision 6).
- Embutir PTY interativo, App Store e bots autônomos no mesmo lançamento (Kiro Crew) — não adotamos na V1, porque não compartilhamos a condição de substituir o gerenciador de janelas/terminal nem o ecossistema de bots pessoais que já roda no Orca.

## Shape

O Aurora V1 é um monorepo Turborepo em Bun composto por um daemon local durável (`AuroraDaemon`, HTTP + SSE + SQLite) que coordena sessões multi-modelo, runs da fábrica e uma fila única de aprovações, consumido por uma TUI de 3 colunas em OpenTUI/React estruturada em Feature-Sliced Design. Ao operar no teclado, a TUI envia comandos ao daemon e recebe eventos incrementais por SSE com cursor, enquanto o daemon mantém execuções ativas mesmo após o fechamento do terminal e guarda o histórico, os gates e as concessões de efeito em um único banco local. A porta de mão única é o contrato HTTP + SSE + fila `ApprovalRequest` junto com o isolamento do `@earendil-works/pi-durable` atrás de `ProviderExecutor`, pois mudar o protocolo ou acoplar o esquema à biblioteca experimental exigiria migrar dados e quebrar a TUI e o futuro Mobile.

A alternativa mais pesada — armazenar todas as entidades de produto (projetos, tarefas, runs, gates, aprovações) diretamente como documentos e tarefas internos do `@earendil-works/pi-durable` sem o servidor modular do `pantheon-v2` — só venceria se o `pi-durable` já tivesse API estável com garantias de compatibilidade e se o `pantheon-v2` não tivesse provado sua espinha de fronteiras, recovery e entrega.

## Key decisions

1. **Um único daemon local (`AuroraDaemon`) é o dono de todo estado durável de produto e execução; a TUI e o futuro Mobile são clientes descartáveis via HTTP + SSE.** Fechar a TUI apenas encerra a conexão do cliente sem interromper turnos ou runs em andamento, e o cliente Mobile da Fase 2 conecta exatamente nos mesmos endpoints sem duplicar regras de negócio.
2. **Cada fato durável tem exatamente um slice escritor no daemon, imposto por `FactRegistry` em tempo de teste.** Qualquer escrita cruzada de tabela, importação interna entre slices ou migração fora da sequência contígua (com backup automático pré-migração) falha o build, seguindo o padrão provado no `pantheon-v2`.
3. **Toda mutação em repositório e toda entrega de PR passam por `EffectBoundary` com `AuthGrant` de escopo explícito (`once`, `session`, `always`) e autoridade de merge presa ao `headSha` exato.** Vereditos de revisão ou aprovações de plano nunca concedem permissão de merge; um merge é recusado antes de chamar o forge se a autorização estiver ausente, expirada, apontar para outro `headSha` ou se checks obrigatórios não estiverem verdes.
4. **A execução de agentes fica atrás de `ProviderExecutor`, isolando `@earendil-works/pi-durable` do domínio de produto.** Como o `pi-durable` é experimental e sujeito a quebras sem aviso, o daemon persiste seus próprios fatos de sessão/turn/run e apenas referencia a identidade do executor; se o spike do `pi-durable` revelar incompatibilidade sob Bun ou OAuth, o adaptador pode usar o executor CLI JSONL do `pi` sem alterar contratos nem telas.
5. **Toda ação humana pendente — permissão de ferramenta no chat, gate `awaiting_decision` da fábrica ou autorização de merge — converge para uma única entidade `ApprovalRequest`.** A barra direita da TUI (e o Inbox do Mobile na Fase 2) consome essa fila única sem sequestrar a sessão aberta no centro, e a resolução é atômica e idempotente para impedir dupla decisão.
6. **Configuração e temas são declarativos com recarga segura e sem cores literais na UI.** Um erro de sintaxe ou validação em `config.toml` mantém a configuração válida ativa e exibe aviso; em atalhos, chave omitida herda padrão e `[]` desvincula explicitamente; todo valor visual vem de `ThemeManifest` (incluindo sincronização ao vivo com Omarchy), validado por regra de lint.
7. **Todo o monorepo adota Feature-Sliced Design pragmático, adaptado ao papel de cada app, com as regras documentadas inicialmente em `AGENTS.md`.** O `daemon` usa camadas `app → features → entities → shared` (sem `pages`); a `tui` usa `app → widgets → features → entities → shared` (sem `pages`, pois é um cockpit de tela única); o futuro `mobile`/web adiciona `pages` quando entrar na Fase 2. As convenções de pastas, nomenclatura `kebab-case`, tokens de tema e uso restrito de `useEffect` (apenas em hooks reutilizáveis de sincronização externa) vivem inicialmente em `AGENTS.md`, promovendo para regras mecânicas de lint apenas o que se provar estável.

## Work

| Slice | Delivers | Status |
|---|---|---|
| [ConfigAndTheme](#configandtheme) | `config.toml` com hot-reload seguro, keybinds em 3 estados, diagnóstico de conflitos e `ThemeManifest` com presets + sync Omarchy | clear |
| [DaemonAndAuthority](#daemonandauthority) | Ciclo de vida do `AuroraDaemon`, SQLite com migrações e backup, `FactRegistry`, `EffectBoundary`, `AuthGrant` e `Project` | clear |
| [PiSession](#pisession) | Sessões multi-modelo duráveis, SSE com cursor/resync, recuperação pós-crash e `ProviderExecutor` (`pi-durable` primário validado sob Bun 1.5.0 + fallback CLI) | clear |
| [ApprovalQueue](#approvalqueue) | Fila unificada `ApprovalRequest` (permissões de ferramenta + gates + merge) com resolução atômica e stream SSE para TUI e Mobile | clear |
| [FactoryRun](#factoryrun) | Board `Task` com ciclo de vida TUIOS (`todo..done`, `holder`, `manual/pull/auto`, `verify`, circuit breaker), fix-loop (2 rodadas → pausa `--draft`), `ship` seguro por `headSha` e `delegate`/`fan` sobre `fob` | clear |
| [TuiShell](#tuishell) | Shell OpenTUI/React (`@opentui/core` + `@opentui/react`) de 3 colunas com resize/3 estados (`Navegação` à esquerda, `Chat`/`Board` no centro, `Needs You`/`Diff`/`Limits` à direita), estados ricos/contexto de sessão e adaptador `fob` (`--lease`) para sessões em worktree isolada | clear |
| [QuotaAndArtifacts](#quotaandartifacts) | `ProviderQuota` (cotas Claude/Codex com guarda de segredos) e `Artifact` (planos, reviews, ADRs, diffs com visualização no Centro) | spike |

Order: `DaemonAndAuthority` → `ConfigAndTheme` → `PiSession` → `ApprovalQueue` → `FactoryRun` → `TuiShell` → `QuotaAndArtifacts`.

Already handled by existing code:
- Política de serialização de testes (`--test-concurrency=1`, zero Chrome paralelo) — já estabelecida como convenção operacional do workspace.
- Redação linear de segredos em evidências (`REDACTION_GENERATION`) e normalização de `StoredFinding` (máx. 50 itens / 20.000 chars) — portadas diretamente do domínio do Motor no `aurora-ex-01`.

Derivable from the repository, left to the plan: formatação de erros de validação Zod, ordem de ordenação secundária por timestamp, limpeza de espaços em inputs, estrutura de pastas por slice no servidor e naming kebab-case — tudo conforme as convenções já estabelecidas no `pantheon-v2`.

---

### ConfigAndTheme

**Delivers** leitura e recarga ao vivo de `config.toml`, resolução de atalhos em três estados com detector de conflitos e resolução de `ThemeManifest` com presets (Catppuccin, Kanagawa) e sincronização automática com o Omarchy. **Status: clear.**

| State | What should happen | Caller sees |
|---|---|---|
| Primeira execução sem `config.toml` | Cria configuração padrão em memória (e opcionalmente grava template inicial sob comando) usando tema `omarchy` se presente ou `catppuccin-mocha` | Config ativa válida; nenhum erro |
| Usuário salva `config.toml` válido | Aplica aparência, sidebars, tema e keybinds imediatamente sem reiniciar a TUI nem o daemon | Atualização visual imediata + confirmação discreta na status bar |
| Usuário salva `config.toml` com erro de sintaxe ou token inválido | Recusa a nova versão, mantém a última configuração válida em memória sem derrubar a TUI | Banner de erro nomeando chave/token inválido (`config_invalid`) |
| Atalho omitido vs. `[]` vs. customizado | Omitido herda padrão; `[]` desvincula explicitamente e permanece vazio no próximo boot; lista customizada substitui o padrão | Mapa efetivo de teclas coerente; `keybinds doctor` reporta colisões por escopo |
| Omarchy troca o tema ativo com `theme = 'omarchy'` | Watcher detecta atualização do arquivo gerado pelo template do Omarchy e recarrega a paleta ao vivo sem editar `config.toml` | Paleta da TUI atualizada instantaneamente |
| Omarchy troca o tema com tema manual fixado (ex.: `theme = 'kanagawa-wave'`) | Ignora evento do Omarchy e preserva o tema escolhido manualmente | Tema manual inalterado |
| `appearance.background = 'off'` vs `'theme'` vs `'#RRGGBB'` | `'off'` preserva transparência do terminal; `'theme'` usa `bg` da paleta; hex usa a cor informada por superfície | Renderização respeita a preferência por superfície |

`GET /api/config/theme` → `200` `{ activeTheme, source, palette, backgroundMode, error }`
`PUT /api/config/theme` `{ theme, backgroundMode }` → `200` `{ activeTheme, palette }`

Alternativas consideradas: sincronizar o Omarchy reescrevendo `config.toml` via hook shell (como o `tuios` faz hoje) — vence apenas se o Omarchy não suportar template dedicado para o Aurora; usar template nativo evita sobrescrever edições manuais do usuário em `config.toml`.

---

### DaemonAndAuthority

**Delivers** ciclo de vida do processo `AuroraDaemon` em segundo plano, banco SQLite com migrações versionadas e backup automático, registro `FactRegistry`, fronteira `EffectBoundary` com `AuthGrant` e cadastro de `Project`. **Status: clear.** Sustenta Key decisions 1, 2 e 3.

| State | What should happen | Caller sees |
|---|---|---|
| TUI inicia e daemon já está ativo no socket/porta local | Conecta ao daemon existente após verificar `health` e versão do contrato | `200` `{ status: "ok", protocolVersion, pid }` |
| TUI inicia e daemon não está rodando | Sobe `AuroraDaemon` em processo desacoplado, aguarda `health` pronto e conecta | Conexão transparente; sessões anteriores restauradas |
| TUI fecha (`q` ou encerramento do terminal) | Desconecta apenas o cliente; daemon permanece vivo rodando sessões e runs ativos | Cliente encerra com exit `0`; trabalho segue em fundo |
| Encerramento explícito do daemon (`aurora daemon stop`) com execuções ativas | Pede confirmação ou drena com flag `--force`, marcando turnos interrompidos na próxima subida | `200` `{ stopping: true, activeRuns }` |
| Ação de escrita/shell/PR sem `AuthGrant` válido | `EffectBoundary` registra recusa no ledger de auditoria antes de tocar filesystem ou forge | `403` `{ error: "missing_grant", requiredScope, target }` |
| Ação com `AuthGrant` de escopo `once` | Consome o grant atomicamente na mesma transação do efeito; segunda tentativa falha | `200` na primeira; `403` `grant_spent` na segunda |
| Ação com `AuthGrant` de escopo `session` ou `always` | Autoriza dentro do escopo declarado (`session` expira ao fechar a sessão; `always` persiste) | `200` com `operationId` auditado |
| Cadastro de `Project` com caminho inexistente ou fora de repositório git | Recusa cadastro sem gravar registro parcial | `400` `{ error: "invalid_project_path" }` |

`GET /api/health` → `200` `{ status, protocolVersion, pid, uptimeMs, activeSessions, pendingApprovals }`
`GET /api/projects` → `200` `{ projects }`
`POST /api/projects` `{ name, rootPath, defaultBranch, approvalPolicy }` → `201` `{ project }`
`POST /api/grants` `{ scope, capability, projectId, sessionId? }` → `201` `{ grant }`
`DELETE /api/grants/:id` → `200` `{ revoked: true }`

Table `project`; sem alterações em tabelas existentes.

| Column | Type | Null | References | Note |
|---|---|---|---|---|
| `id` | text | no | — | PK (`prj_*`) |
| `name` | text | no | — | único, 1..160 chars |
| `root_path` | text | no | — | caminho absoluto normalizado, único |
| `default_branch` | text | no | — | default `'main'` |
| `approval_policy` | text | no | — | `'ask' \| 'auto_workspace'` |
| `status` | text | no | — | `'active' \| 'paused' \| 'archived'` |
| `created_at` | text | no | — | ISO-8601 |

Table `auth_grant`; sem alterações em tabelas existentes.

| Column | Type | Null | References | Note |
|---|---|---|---|---|
| `id` | text | no | — | PK (`grt_*`) |
| `scope` | text | no | — | `'once' \| 'session' \| 'always'` |
| `capability` | text | no | — | `'read' \| 'edit' \| 'shell' \| 'delivery' \| 'merge'` |
| `project_id` | text | yes | `project.id` | escopo do repositório |
| `session_id` | text | yes | `session.id` | obrigatório quando `scope = 'session'` |
| `spent_at` | text | yes | — | preenchido atomicamente quando `scope = 'once'` |
| `revoked_at` | text | yes | — | revogação explícita |
| `created_at` | text | no | — | ISO-8601 |

Table `effect_audit`; sem alterações em tabelas existentes.

| Column | Type | Null | References | Note |
|---|---|---|---|---|
| `operation_id` | text | no | — | PK (`op_*`), escritor único `EffectBoundary` |
| `origin` | text | no | — | `'session' \| 'factory_run' \| 'operator' \| 'system'` |
| `action` | text | no | — | ex.: `'project.write'`, `'pr.open'`, `'pr.merge'` |
| `target` | text | no | — | identificador canônico do alvo |
| `grant_id` | text | yes | `auth_grant.id` | grant que autorizou (nulo em recusa) |
| `outcome` | text | no | — | `'allowed' \| 'refused' \| 'failed'` |
| `reason` | text | yes | — | código de recusa/erro |
| `created_at` | text | no | — | ISO-8601 |

Alternativas consideradas: transporte por Unix Domain Socket puro em vez de HTTP localhost — vence apenas se nunca houvesse cliente Mobile; HTTP + SSE em loopback permite que o Tailscale Serve na Fase 2 exponha a mesma API sem camada de tradução.

---

### PiSession

**Delivers** criação, retomada, fork, troca de modelo e streaming durável de conversas via `ProviderExecutor` (com `@earendil-works/pi-durable` primário sobre `openNodeSqliteStorage` sob Bun `1.5.0` e adaptador de credenciais, mantendo fallback CLI JSONL), com replay por cursor `seq`, resync completo e recuperação determinística de quedas. **Status: clear.** Sustenta Key decisions 1 e 4.

| State | What should happen | Caller sees |
|---|---|---|
| Nova sessão criada no `cwd` ou `projectId` | Persiste `session` com modelo padrão e `permissionMode`; devolve sessão pronta para o primeiro turno | `201` `{ session }` |
| Envio de mensagem sem provedor/modelo válido configurado | Grava entrada do usuário, marca turno `refused` (`provider_calls = 0`), grava aviso durável e não inicia executor | `409` `{ error: "provider_not_configured" }` + evento `error` |
| Envio de mensagem com turno em andamento | Enfileira submissão (`queued`) ou aplica steer explícito sem perder ordem nem iniciar dois executores concorrentes | `202` `{ turnId, status: "queued" }` |
| Cliente reconecta com `?after=<seq>` válido | Inscreve live primeiro, reenvia entradas duráveis com `seq > after` em ordem e só então libera eventos live (deduplicados por `seq`) | Stream SSE `entry` → live (`fragment`, `tool`, `turn`) |
| Cliente conecta sem cursor, cursor inválido ou maior que o head | Emite exatamente um evento `resync` com todas as entradas, turnos e `headSeq`; cliente substitui estado local | Evento SSE `resync` |
| Executor morre no meio do turno enquanto daemon vive | Marca turno `interrupted`, persiste entrada parcial (`partial: true`) + aviso durável de que nada foi reenviado; sessão segue aceitando novas mensagens | Eventos SSE `entry` (parcial + notice), `turn` (`interrupted`), `error` (`executor_lost`) |
| Daemon inteiro morre no meio do turno | Na próxima subida, antes de atender requisições, recovery marca todos os turnos `running` como `interrupted` + aviso durável (sem reenvio automático) | Ao reabrir: notice de interrupção e sessão pronta para continuar |
| Tool exige permissão no modo `ask` | Pausa execução da tool, cria `ApprovalRequest` vinculado ao turno e aguarda decisão (`approve` → executa; `deny` → devolve recusa ao modelo) | Evento `tool` (`awaiting_approval`) + item na `ApprovalQueue` |
| Troca de modelo ou nível de esforço no meio da sessão | Atualiza `model_ref` e `thinking_level` da sessão; próximo turno já usa a nova seleção preservando o histórico | `200` `{ session }` |
| Fork de sessão a partir de um `seq` | Cria nova sessão copiando referência/prefixo até `seq` sem mutar a sessão original | `201` `{ session }` |

`GET /api/sessions` → `200` `{ sessions }`
`POST /api/sessions` `{ projectId?, cwd, title?, modelRef?, permissionMode? }` → `201` `{ session }`
`POST /api/sessions/:id/messages` `{ content, mode?: "send" | "steer" }` → `202` `{ turnId, seq }`
`PATCH /api/sessions/:id` `{ title?, modelRef?, thinkingLevel?, permissionMode? }` → `200` `{ session }`
`POST /api/sessions/:id/fork` `{ atSeq? }` → `201` `{ session }`
`POST /api/sessions/:id/abort` → `200` `{ aborted: true }`
`GET /api/sessions/:id/events?after=<seq>` → `200` `text/event-stream` (`resync | entry | fragment | tool | turn | error`)

Table `session`; sem alterações em tabelas existentes.

| Column | Type | Null | References | Note |
|---|---|---|---|---|
| `id` | text | no | — | PK (`ses_*`) |
| `project_id` | text | yes | `project.id` | opcional para chat avulso em `cwd` |
| `cwd` | text | no | — | diretório de trabalho da sessão |
| `title` | text | no | — | título editável ou derivado da 1ª mensagem |
| `model_ref` | text | no | — | ex.: `anthropic/claude-opus-5-5`, `openai-codex/gpt-6.2-sol`, `opencode-go/deepseek-v4.1-flash` |
| `thinking_level` | text | no | — | `'off' \| 'low' \| 'medium' \| 'high'` |
| `permission_mode` | text | no | — | `'ask' \| 'auto'` |
| `executor_ref` | text | yes | — | identidade opaca do `pi-durable` (ex.: `conversationId`) |
| `forked_from_session_id` | text | yes | `session.id` | linhagem de fork |
| `last_active_at` | text | no | — | índice para ordenação na barra esquerda |
| `created_at` | text | no | — | ISO-8601 |

Table `session_turn`; sem alterações em tabelas existentes.

| Column | Type | Null | References | Note |
|---|---|---|---|---|
| `id` | text | no | — | PK (`trn_*`) |
| `session_id` | text | no | `session.id` | índice `(session_id, created_at)` |
| `status` | text | no | — | `'queued' \| 'running' \| 'confirmed' \| 'interrupted' \| 'refused'` |
| `model_ref` | text | no | — | modelo efetivo do turno |
| `provider_calls` | integer | no | — | gravado como `1` antes da chamada ao provedor |
| `error_reason` | text | yes | — | `'executor_lost' \| 'provider_failed' \| 'provider_not_configured' \| 'aborted'` |
| `usage_json` | text | yes | — | tokens e custo do turno quando reportados |
| `created_at` | text | no | — | ISO-8601 |
| `finished_at` | text | yes | — | ISO-8601 |

Table `session_entry`; sem alterações em tabelas existentes.

| Column | Type | Null | References | Note |
|---|---|---|---|---|
| `session_id` | text | no | `session.id` | PK composta `(session_id, seq)` |
| `seq` | integer | no | — | monotônico por sessão; cursor SSE |
| `turn_id` | text | yes | `session_turn.id` | turno dono da entrada |
| `role` | text | no | — | `'user' \| 'assistant' \| 'tool' \| 'system'` |
| `kind` | text | no | — | `'message' \| 'tool_call' \| 'tool_result' \| 'diff_card' \| 'run_yourself' \| 'follow_up' \| 'interrupt' \| 'notice'` |
| `partial` | integer | no | — | `0 \| 1` (fragmento salvo após queda; nunca promovido a resposta) |
| `payload_json` | text | no | — | conteúdo validado por contrato (redigido em evidências) |
| `created_at` | text | no | — | ISO-8601 |

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> refused: provider_not_configured
  queued --> running: executor_started
  running --> confirmed: answer_committed
  running --> interrupted: executor_lost / daemon_restart / aborted
  confirmed --> [*]
  interrupted --> [*]
  refused --> [*]
```

Alternativas consideradas: executor CLI JSONL do `pi` (padrão `pantheon-v2`) como driver primário — fica como fallback atrás de `ProviderExecutor` caso uma release futura do `pi-durable` quebre compatibilidade. (Nota do spike PASS: `openNodeSqliteStorage` via `node:sqlite`, 32/32 testes de conformidade, crash-resume pós-SIGKILL e turno real passaram sob Bun `1.5.0`; o adaptador de credenciais deve tratar refresh/write-back de OAuth na implementação do slice sem corromper o arquivo do Pi.)

---

### ApprovalQueue

**Delivers** fila unificada `ApprovalRequest` (permissões de ferramenta de sessões, gates `awaiting_decision` de runs da fábrica e autorizações de merge) com resolução atômica em 1 tecla e stream SSE compartilhado entre a barra direita da TUI e o futuro Mobile. **Status: clear.** Sustenta Key decision 5.

| State | What should happen | Caller sees |
|---|---|---|
| Nova permissão de ferramenta ou gate de run gerado | Grava `approval_request` com status `pending`, emite evento SSE `approval_created` sem mudar a sessão aberta no cliente | Badge incremental na barra direita + item no topo da fila |
| Operador aprova (`approve`) com ou sem nota | Transação atômica marca `approved`, grava `AuthGrant` quando aplicável, notifica o dono (`PiSession` ou `FactoryRun`) e emite `approval_resolved` | `200` `{ approval }` |
| Operador nega (`deny`) ou pede ajuste com nota (`reply_with_note`) | Transação atômica marca `denied` ou `replied`, entrega a razão/nota ao dono (tool recusa ou run dispara nova instrução/pausa) e emite `approval_resolved` | `200` `{ approval }` |
| Dois clientes (ou tecla repetida) tentam decidir o mesmo item | Segunda resolução perde a corrida atômica e não dispara efeito duplicado | `409` `{ error: "approval_already_resolved", currentStatus }` |
| Sessão ou run dono é cancelado/abortado enquanto item está `pending` | Marca `approval_request` como `expired` automaticamente e remove da contagem pendente | Evento SSE `approval_resolved` (`expired`) |
| Operador abre a fila estando vazia | Exibe estado vazio limpo com histórico recente colapsado | `200` `{ pending: [], recent: [...] }` |

`GET /api/approvals?status=pending|all` → `200` `{ approvals, pendingCount }`
`POST /api/approvals/:id/resolve` `{ action: "approve" | "deny" | "reply", optionId?, note?, grantScope?: "once" | "session" | "always" }` → `200` `{ approval }`
`GET /api/approvals/events` → `200` `text/event-stream` (`snapshot | approval_created | approval_resolved`)

Table `approval_request`; sem alterações em tabelas existentes.

| Column | Type | Null | References | Note |
|---|---|---|---|---|
| `id` | text | no | — | PK (`apr_*`) |
| `kind` | text | no | — | `'tool_permission' \| 'factory_gate' \| 'merge_authorization'` |
| `source_type` | text | no | — | `'session' \| 'factory_run'` |
| `source_id` | text | no | — | `session.id` ou `factory_run.id` |
| `title` | text | no | — | resumo curto exibido na barra direita |
| `prompt` | text | no | — | pergunta objetiva (estilo Needs You) |
| `options_json` | text | yes | — | opções estruturadas quando houver |
| `context_json` | text | no | — | resumo redigido (comando, diff, `decisionDigest`, `headSha`, link PR) |
| `status` | text | no | — | `'pending' \| 'approved' \| 'denied' \| 'replied' \| 'expired'`; índice `(status, created_at)` |
| `resolution_action` | text | yes | — | ação escolhida |
| `resolution_note` | text | yes | — | nota opcional do operador |
| `resolved_at` | text | yes | — | ISO-8601 |
| `created_at` | text | no | — | ISO-8601 |

```mermaid
sequenceDiagram
  participant C as Client
  participant S as ApprovalService
  participant P as ApprovalStore
  participant DB
  participant O as OwnerSlice
  C->>S: resolve(approvalId, action, note)
  S->>P: read(approvalId)
  alt not found
    S-->>C: 404 — approval_not_found
  end
  S->>P: resolveIfPending(approvalId, action, note)
  P->>DB: BEGIN · update approval_request · write grant/audit if needed
  alt another resolution won the race
    P->>DB: ROLLBACK — no duplicate grant or side effect
    S-->>C: 409 — approval_already_resolved
  else
    P->>DB: COMMIT
    S->>O: resume(sourceType, sourceId, resolution)
    S-->>C: 200 — resolved
  end
```

---

### FactoryRun

**Delivers** board durável `Task` com o ciclo de vida operacional do `tuios` (`todo → plan → doing → verify → review → shipped → done`, posse única `holder` via `claim`/`release`, marcações `blocked` e `ask_first`, dispatch `manual | pull | auto` com `cap`, `verify` automático na worktree sem agente fechar `done`, auto-stage por eventos de PR e circuit breaker `pause`/`quiet`/3 falhas/`limit_reached`), integrado ao fix-loop de 2 rodadas → pausa `awaiting_decision` com PR `--draft`, `ship` seguro (`commit`/`merge`/`push`/`pr`) amarrado ao `headSha` exato e `delegate`/`fan` sobre worktrees isoladas do `fob`. **Status: clear.** Sustenta Key decisions 2, 3 e 5.

| State | What should happen | Caller sees |
|---|---|---|
| Tarefa criada no backlog de um projeto | Persiste `task` na coluna `backlog` com prioridade e posição; nunca mistura coluna física com `Blocked` | `201` `{ task }` |
| Run entra em `awaiting_decision` | Tarefa aparece uma única vez na faixa derivada `Blocked` e some da coluna física; contagem da coluna mostra `n (+k bloqueados)` | Board exibe faixa `Blocked` + item na `ApprovalQueue` |
| Operador tenta mover cartão que está na faixa `Blocked` entre colunas | Recusa movimentação enquanto o gate está aberto (ações permitidas: abrir decisão ou inspecionar cartão) | `409` `{ error: "task_blocked_by_gate" }` |
| Gate resolvido (retomada ou cancelamento) | Cartão sai de `Blocked` e volta automaticamente à posição guardada na sua coluna física | Board atualizado via SSE |
| Revisão fria reprova na rodada `fix_round < 2` | Normaliza e redige `StoredFinding`s (máx. 50 / 20.000 chars), incrementa `fix_round` e dispara nova rodada de build de correção | Estágio `implement` (fix round `k+1`) |
| Revisão fria reprova ao atingir `fix_round = 2` | Pausa run em `awaiting_decision`, calcula `decisionDigest` (SHA-256), mantém/cria PR em `--draft` com achados anexados e abre `ApprovalRequest` na barra direita | Run pausado + card de decisão na `ApprovalQueue` |
| Tentativa de abrir PR repetida após queda/retry | Deriva branch por identidade `run:<id>`, consulta o forge antes de criar e adota PR existente se já aberto | Mesmo `DeliveryReceipt` sem PR duplicado |
| Tentativa de merge sem autorização do operador, com `headSha` divergente ou checks não verdes | `EffectBoundary` recusa antes de chamar o forge; registra recusa no ledger | `403` / `409` (`merge_unauthorized`, `head_mismatch` ou `checks_not_green`) |
| Merge autorizado com checks verdes no `headSha` exato | Chama forge, relê estado no forge para confirmar `merged` e só então grava `DeliveryReceipt` como `merged` e conclui run | `200` `{ receipt, status: "merged" }` |

`GET /api/projects/:projectId/board` → `200` `{ columns, blockedTasks, counts }`
`POST /api/projects/:projectId/tasks` `{ title, summary?, priority? }` → `201` `{ task }`
`PATCH /api/tasks/:id` `{ title?, summary?, priority?, column?, position? }` → `200` `{ task }`
`POST /api/tasks/:id/runs` `{ preset?: "simple" | "standard" | "two_stage", roleModels? }` → `201` `{ run }`
`GET /api/runs/:id` → `200` `{ run, stages, findings, receipt }`
`POST /api/runs/:id/stop` `{ reason? }` → `200` `{ run }`
`POST /api/runs/:id/deliver` `{ draft?: boolean }` → `200` `{ receipt }`
`POST /api/runs/:id/merge` `{ headSha }` → `200` `{ receipt }`

Table `task`; sem alterações em tabelas existentes.

| Column | Type | Null | References | Note |
|---|---|---|---|---|
| `id` | text | no | — | PK (`tsk_*`) |
| `project_id` | text | no | `project.id` | índice `(project_id, column, position)` |
| `title` | text | no | — | máx. 160 chars |
| `summary` | text | yes | — | máx. 2000 chars |
| `column` | text | no | — | `'backlog' \| 'in_progress' \| 'review' \| 'done'` (`Blocked` é derivado) |
| `priority` | text | no | — | `'low' \| 'medium' \| 'high' \| 'urgent'` |
| `position` | integer | no | — | posição persistida na coluna física |
| `active_run_id` | text | yes | `factory_run.id` | run atual vinculado |
| `updated_at` | text | no | — | ISO-8601 |

Table `factory_run`; sem alterações em tabelas existentes.

| Column | Type | Null | References | Note |
|---|---|---|---|---|
| `id` | text | no | — | PK (`run_*`) |
| `project_id` | text | no | `project.id` | repositório alvo |
| `task_id` | text | no | `task.id` | identidade única para projeção `Blocked` |
| `preset` | text | no | — | `'simple' \| 'standard' \| 'two_stage'` |
| `current_stage` | text | no | — | estágio ativo do preset |
| `execution_state` | text | no | — | `'queued' \| 'running' \| 'awaiting_decision' \| 'completed' \| 'failed' \| 'stopped'` |
| `fix_round` | integer | no | — | default `0` |
| `fix_budget` | integer | no | — | default `2` |
| `decision_digest` | text | yes | — | `sha256:...` da pausa atual |
| `findings_json` | text | yes | — | `StoredFinding[]` sempre redigidos |
| `worktree_path` | text | yes | — | cópia isolada do run |
| `created_at` | text | no | — | ISO-8601 |
| `updated_at` | text | no | — | ISO-8601 |

Table `delivery_receipt`; sem alterações em tabelas existentes.

| Column | Type | Null | References | Note |
|---|---|---|---|---|
| `id` | text | no | — | PK (`dlv_*`) |
| `run_id` | text | no | `factory_run.id` | único por run |
| `branch` | text | no | — | derivado de `run:<id>` |
| `pr_url` | text | yes | — | URL do PR no forge |
| `pr_number` | integer | yes | — | número do PR |
| `is_draft` | integer | no | — | `0 \| 1` |
| `head_sha` | text | yes | — | SHA atual conhecido |
| `ci_status` | text | no | — | `'passing' \| 'failing' \| 'pending' \| 'none' \| 'unknown'` |
| `merge_authorized_sha` | text | yes | — | SHA exato autorizado pelo operador |
| `status` | text | no | — | `'draft' \| 'open' \| 'merged' \| 'closed'` |
| `updated_at` | text | no | — | ISO-8601 |

```mermaid
erDiagram
  project ||--o{ task : contains
  project ||--o{ session : scopes
  task ||--o{ factory_run : spawns
  factory_run ||--o| delivery_receipt : delivers
  factory_run ||--o{ approval_request : pauses_for
  session ||--o{ approval_request : asks_for
```

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> running: supervision_admits
  running --> running: stage_passed / review_rejected_under_budget
  running --> awaiting_decision: fix_budget_exhausted_or_gate
  awaiting_decision --> running: approval_resume
  awaiting_decision --> stopped: approval_cancel
  running --> completed: delivery_merged_or_done
  running --> failed: unrecoverable_error
  running --> stopped: operator_stop
```

```mermaid
sequenceDiagram
  participant M as MotorOrchestrator
  participant R as ReviewVerdict
  participant D as DeliveryService
  participant F as FactoryStore
  participant A as ApprovalService
  M->>R: evaluate(buildN, findings)
  alt mustFix > 0 and fix_round < fix_budget
    M->>F: increment fix_round · persist redacted findings
    M->>M: schedule fix build
  else mustFix > 0 and fix_round == fix_budget
    M->>D: ensureDraftPr(runId, redactedFindings)
    M->>F: set execution_state = awaiting_decision · decisionDigest
    M->>A: createApproval(factory_gate, runId, prUrl, digest)
  else approved
    M->>D: verifyChecksAndReady(runId)
  end
```

---

### TuiShell

**Delivers** interface OpenTUI/React (`@opentui/core` + `@opentui/react`) em Feature-Sliced Design (`app → widgets → features → entities → shared`, sem `pages/`) conectada ao daemon local via HTTP + SSE, com **Esquerda (`Navegação`)** agrupando seções recolhíveis (`Sessões` primeiro, `Telas` com `Board`, `Projetos` abaixo) em 3 estados (`expanded` 18–42 cols → `rail` 5 cols só ícones → `hidden` 0 cols), **Centro** limpo alternando entre `Chat` e `Board`, **Direita** (`Needs You` | `Diff` | `Limits`) ajustável em 28–60 cols e recolhível, navegação 100% teclado (`<Space>` which-key, `Ctrl+P` Command Bar fuzzy, `<`/`>` resize, modo Zen/Foco), estados ricos de sessão (`working`/`silent`/`needs_input`/`done`/`idle`/`errored`/`limit_reached`/`settled` + telemetria de contexto), handoff externo para `$EDITOR` e **adaptador de worktree `fob`** (`fob get --lease --json` / `fob return --if-lease-id`, com fallback git worktree) para criar sessões isoladas desde o dia 1. **Status: clear.** Sustenta Key decisions 1, 5, 6 e 7.

| State | What should happen | Caller sees |
|---|---|---|
| Primeira abertura sem sessões nem projetos | Abre direto no chat pronto para digitar no `cwd`; barra esquerda exibe `▾ Sessões (0)` e convite discreto em `▾ Projetos` | Tela de 3 colunas sem tela vazia de boas-vindas |
| Reabertura normal com sessões existentes | Restaura a última sessão ativa com replay/resync SSE no centro; atualiza badges da direita e telemetria de contexto | Conversa exatamente onde parou |
| Nova sessão criada com isolamento de worktree (`fob`) | Daemon adquire lease durável via `fob get --lease --json` (ou fallback git worktree), persiste `worktree_path`/`lease_id` na sessão e inicia no diretório isolado; ao fechar a sessão, devolve via `fob return --if-lease-id` somente se limpa (ou preserva se dirty) | Sessão aberta em worktree isolada sem conflito com outras sessões no mesmo repo |
| Chega `ApprovalRequest` de outra sessão ou run | Mantém foco no centro sem interromper digitação; acende contador/destaque no topo da barra direita e na aba `Needs You` | Badge visível na direita; `<Space> g` abre/foca a fila (`a` aprovar, `s` sessão, `d` negar, `r` nota, `Enter` ir para sessão dona) |
| Operador cicla barra Esquerda (`expanded → rail → hidden`) ou redimensiona (`<`/`>`) | Alterna entre lista completa (18–42c), rail de ícones (5c) e oculta (0c); resize respeita mínimo/máximo e largura mínima protegida do Centro | Transição instantânea e persistida no estado da sessão/config |
| Operador abre aba `Diff` na barra Direita | Lista arquivos alterados e exibe diff unificado do workspace/worktree da sessão ativa ao lado do chat; `e` abre no `$EDITOR` (`nvim`) | Diff legível ao lado do chat sem perder a conversa no Centro |
| Operador aciona modo Foco / Zen | Recolhe barra esquerda e direita mantendo apenas o Centro + linha fina de status com badge discreto de aprovações | Área máxima para chat ou board |
| Operador seleciona `▤ Board` na navegação esquerda | Troca o Centro para a tela `Board` (pronta no shell para receber os endpoints do `FactoryRun`) mantendo `Needs You` e `Diff` acessíveis na direita | Alternância instantânea sem recarregar streams SSE |
| Operador abre arquivo no `$EDITOR` ou dispara "Execute você mesmo" | Suspende renderização raw da TUI de forma limpa (ou copia comando para clipboard conforme escolha), executa `$EDITOR` e restaura a TUI no retorno | Terminal limpo no `nvim` e retorno intacto ao Aurora |
| Daemon cai ou perde conexão enquanto TUI está aberta | Exibe faixa de reconexão com backoff exponencial sem apagar o que está na tela; ao reconectar faz replay/resync | Indicador de reconexão → recuperação automática |
| Terminal estreito (< 120 colunas) | Recolhe automaticamente a barra esquerda para `rail` (ou `hidden` abaixo de 90 cols) preservando Centro + `Needs You` legíveis | Layout legível sem sobreposição de bordas |

`GET /api/sessions/:id/diff` → `200` `{ files, unifiedDiff, truncated, worktreePath }`
`POST /api/sessions` (extensão) `{ projectId?, cwd?, worktree?: "none" | "isolated", title?, modelRef?, permissionMode? }` → `201` `{ session }`
`PATCH /api/sessions/:id` (extensão) `{ settled?: boolean }` → `200` `{ session }`

Alternativas consideradas: `@opentui/solid` em vez de `@opentui/react` — descartada pelo comandante na V1 (O1) para preservar alinhamento React (`aurora/react-effects`) com o futuro cliente Mobile; `Ink` e `@mariozechner/pi-tui` descartados por flicker/limitações de layout de 3 colunas.

Design aprovado: wireframe interativo v3 confirmado pelo comandante em 2026-12-30 (proporções 18–42c esquerda / flex centro / 28–60c direita, 3 estados da esquerda, `Sessões` e `Projetos` recolhíveis, `Board` na navegação esquerda e `Diff` na aba direita).

---

### QuotaAndArtifacts

**Delivers** painel `ProviderQuota` (cotas Claude/Codex lidas apenas de contas autorizadas, com degradação silenciosa e prova de não vazamento de segredos) e hub `Artifact` (planos, reviews, ADRs e diffs legíveis no Centro da TUI). **Status: spike.**

| State | What should happen | Caller sees |
|---|---|---|
| Contas autorizadas respondem normalmente | Atualiza snapshot tipado por conta (`provider`, `account`, `utilization`, `resetsAt`, `fetchedAt`) e exibe resumo na barra direita/status | Pílulas/barras de uso por provedor com timestamp |
| Endpoint de um provedor falha ou fica indisponível | Mantém último valor conhecido com idade (ou oculta silenciosamente se nunca obteve) sem derrubar outras contas nem exibir erro invasivo | Outras contas intactas; conta afetada mostra idade ou some |
| Nenhuma conta OAuth autorizada | Não faz chamadas externas e não mostra erro | Seção de cotas vazia/oculta |
| Tentativa de expor token/header de autenticação em resposta ou log | Redação e fronteira de contrato impedem qualquer credencial de sair do coletor | Zero segredos em API, SSE, logs ou TUI |
| Operador abre artefato (plano, review, ADR ou diff do run) | Carrega conteúdo redigido do banco/repositório no visualizador do Centro com navegação por teclado (`j`/`k`, `/` busca, `e` abrir no `$EDITOR`) | Leitura limpa em tela cheia ou no Centro |
| Artefato não encontrado ou fora do escopo do projeto | Recusa leitura protegendo contra traversal | `404` `{ error: "artifact_not_found" }` |

`GET /api/quotas` → `200` `{ accounts, updatedAt }`
`GET /api/artifacts?projectId=&kind=` → `200` `{ artifacts }`
`GET /api/artifacts/:id` → `200` `{ artifact, content }`

Table `artifact`; sem alterações em tabelas existentes.

| Column | Type | Null | References | Note |
|---|---|---|---|---|
| `id` | text | no | — | PK (`art_*`) |
| `project_id` | text | no | `project.id` | índice `(project_id, kind, updated_at)` |
| `run_id` | text | yes | `factory_run.id` | vínculo opcional com run |
| `kind` | text | no | — | `'plan' \| 'review' \| 'adr' \| 'diff' \| 'doc'` |
| `title` | text | no | — | máx. 160 chars |
| `source_ref` | text | yes | — | caminho relativo validado no projeto ou referência interna |
| `content_md` | text | yes | — | conteúdo versionado quando gerenciado pelo daemon |
| `pinned` | integer | no | — | `0 \| 1` |
| `updated_at` | text | no | — | ISO-8601 |

- Spike: validar coleta de cotas de contas OAuth locais (Claude e Codex) sob o daemon em Bun com teste automatizado provando que nenhum token/header aparece em respostas HTTP, SSE ou logs — se os endpoints não documentados exigirem manutenção frágil, `ProviderQuota` entra atrás de feature flag desabilitável em `config.toml` sem bloquear `Artifact` — para ao passar o teste de vazamento zero + provedor mockado (limite: 0,5 dia).

## Sources

- Dossiê REA Kiro Crew + Pi / Pi Durable / Pi Roam (`aurora-ex-01`, 2026-12-29) — fundamentou UX de referência (3 colunas, entrada direta no chat, cards inline, Command Bar) e provou os limites do Pi Roam e o status experimental do `@earendil-works/pi-durable`.
- Mapa arquitetural Onda 2 (`aurora-ex-01`, 2026-12-29) — fundamentou projeção `Blocked` derivada por `taskId`, guardas de segurança do `ProviderQuota` e regras de redação/fix-loop.
- Arquitetura e recuperação de sessão do `pantheon-v2` (2026-11-25) — fundamentou servidor modular flat-by-aggregate em Bun + Elysia + `bun:sqlite`/Drizzle, `FactRegistry`, `EffectBoundary`, `AuthGrant`, SSE cursor/resync, delivery vinculado a `headSha` e lint `fsd-layer-imports` + `theme-tokens`.
- Configuração e sincronização de temas do `tuios` na máquina local (2026-12-29) — fundamentou hot-reload seguro de `config.toml`, semântica de 3 estados para keybinds, `background = 'off'|'theme'|'#hex'` e sincronização com Omarchy.
- Pacote `@opentui/core` (`0.9.17`/`0.9.19`) e documentação `@earendil-works/pi-durable` (`1.12.0`) — fundamentou suporte nativo do OpenTUI em Bun `1.5.0` (vs `--experimental-ffi` em Node 26) e o isolamento obrigatório do `pi-durable` atrás de adaptador.
- Documentação embutida `tuios --skill` (`tasks`, `fleet`, `lead`, `inbox`, `mail`, `ship`, `tml`) e `fob` (`~/Projects/squad/packages/fob`, instalado em `~/.local/bin/fob`) — fundamentou o adaptador de pool de worktrees com leases duráveis (`fob get --lease --json`), o ciclo de vida operacional do Board (`todo..done`, `holder`, `manual/pull/auto`, `verify`, circuit breaker), estados ricos de agente (`silent`/`limit_reached`/`settled`/contexto) e `TML` como referência de Generative UI pós-V1.
