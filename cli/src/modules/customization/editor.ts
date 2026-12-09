/**
 * The catalog editor of Inflexa local: the write interface of the harness over the files of `~/.config/inflexa`.
 *
 * The install has one library, the personal library of its person. Thus the editor gives only the target `user`, and a
 * change of it needs no approval except an added MCP server. A file that does not resolve stays a draft, as the
 * commands and the routes keep it, and a publish only refuses a draft with gaps.
 */

import type {
    CatalogEditor,
    CatalogItemKind,
    CatalogItemSummary,
    EditorDraft,
    EditorRefusal,
    ImportGap,
    ItemRef,
    ItemView,
    SetupChange,
    SetupView,
} from "@inflexa-ai/harness";
import { err, ok, okAsync, ResultAsync, type Result } from "neverthrow";

import { customizationErrorMessage, type CustomizationError, type CustomizationService } from "./service.ts";

/** The reason of a refusal for each kind of error of the service. */
function refusalOf(error: CustomizationError): EditorRefusal {
    const text = customizationErrorMessage(error);
    switch (error.type) {
        case "unknown_agent":
        case "unknown_skill":
        case "unknown_template":
        case "unknown_template_version":
        case "unknown_mcp_server":
        case "unknown_skill_file":
        case "unknown_template_file":
        case "unknown_role":
        case "unknown_reference":
        case "unknown_connector":
            return { reason: "not_found", text };
        case "agent_exists":
        case "skill_exists":
        case "template_exists":
        case "mcp_server_exists":
        case "template_pinned":
            return { reason: "conflict", text };
        case "builtin_agent":
        case "builtin_agent_file":
        case "builtin_skill":
        case "cannot_disable":
            return { reason: "forbidden", text };
        case "io_failed":
        case "config_write_failed":
            return { reason: "unavailable", text };
        default:
            return { reason: "invalid", text };
    }
}

async function fromService<T>(result: ResultAsync<T, CustomizationError>): Promise<Result<T, EditorRefusal>> {
    return await result.mapErr(refusalOf);
}

const NO_GAPS: readonly ImportGap[] = [];

/** The editor over the customization service of the install. */
export function createFileCatalogEditor(service: CustomizationService): CatalogEditor {
    const agentView = (id: string): ResultAsync<ItemView, CustomizationError> =>
        service.readAgentFile(id).andThen((file) =>
            service.listAgents().map((list): ItemView => {
                const agent = list.agents.find((candidate) => candidate.id === id);
                const gaps = (agent?.gaps ?? []).map((gap): ImportGap => ({ reason: gap.reason, reference: gap.reference, message: gap.message }));
                return {
                    kind: "agent",
                    id,
                    description: agent?.description,
                    status: agent === undefined || agent.draft ? "draft" : "published",
                    files: { [`${id}.md`]: file.content },
                    gaps,
                    needsCredential: false,
                };
            }),
        );

    const skillView = (name: string): ResultAsync<ItemView, CustomizationError> =>
        service.showSkill(name).andThen((detail) =>
            ResultAsync.combine(["SKILL.md", ...detail.files].map((path) => service.readSkillFile(name, path))).map((files): ItemView => ({
                kind: "skill",
                id: name,
                description: detail.description,
                status: "published",
                files: Object.fromEntries(files.map((file) => [file.path, file.content])),
                gaps: NO_GAPS,
                needsCredential: false,
            })),
        );

    const templateView = (id: string, version: number | undefined): ResultAsync<ItemView, CustomizationError> =>
        service.showTemplate(id, version).andThen((detail) =>
            ResultAsync.combine(["TEMPLATE.md", ...detail.files].map((path) => service.readTemplateFile(id, path, detail.version))).map((files): ItemView => ({
                kind: "template",
                id,
                version: detail.version,
                description: detail.description,
                status: detail.draft ? "draft" : "published",
                files: Object.fromEntries(files.map((file) => [file.path, file.content])),
                gaps: NO_GAPS,
                needsCredential: false,
            })),
        );

    const mcpView = (name: string): ResultAsync<ItemView, CustomizationError> =>
        service.listMcp().andThen((servers): Result<ItemView, CustomizationError> => {
            const server = servers.find((candidate) => candidate.name === name);
            if (server === undefined) return err({ type: "unknown_mcp_server", name });
            if (!("entry" in server))
                return ok({ kind: "mcp-server", id: name, status: "draft", files: {}, gaps: [{ reason: "invalid", message: server.problem }], needsCredential: false });
            const url = server.entry.type === "http" ? server.entry.url : undefined;
            const needsCredential = server.entry.type === "http" && server.entry.auth === "oauth" && server.signedIn !== true;
            return ok({ kind: "mcp-server", id: name, status: "published", files: {}, gaps: NO_GAPS, url, needsCredential });
        });

    const viewOf = (item: ItemRef): ResultAsync<ItemView, CustomizationError> => {
        switch (item.kind) {
            case "agent":
                return agentView(item.id);
            case "skill":
                return skillView(item.id);
            case "template":
                return templateView(item.id, item.version);
            case "mcp-server":
                return mcpView(item.id);
            default: {
                const _exhaustive: never = item.kind;
                return _exhaustive;
            }
        }
    };

    const list = (kind: CatalogItemKind): ResultAsync<CatalogItemSummary[], CustomizationError> => {
        switch (kind) {
            case "agent":
                return service
                    .listAgents()
                    .map((agents) =>
                        agents.agents.map((agent): CatalogItemSummary => ({
                            kind,
                            id: agent.id,
                            description: agent.description,
                            status: agent.draft ? "draft" : "published",
                        })),
                    );
            case "skill":
                return service
                    .listSkills()
                    .map((skills) =>
                        skills.skills.map((skill): CatalogItemSummary => ({ kind, id: skill.name, description: skill.description, status: "published" })),
                    );
            case "template":
                return service.listTemplates().map((templates) =>
                    templates.templates.map((template): CatalogItemSummary => ({
                        kind,
                        id: template.id,
                        version: template.version,
                        description: template.description,
                        status: template.draft ? "draft" : "published",
                    })),
                );
            case "mcp-server":
                return service
                    .listMcp()
                    .map((servers) =>
                        servers.map((server): CatalogItemSummary => ({ kind, id: server.name, status: "entry" in server ? "published" : "draft" })),
                    );
            default: {
                const _exhaustive: never = kind;
                return _exhaustive;
            }
        }
    };

    const write = (draft: EditorDraft): ResultAsync<ItemView, CustomizationError> => {
        switch (draft.kind) {
            case "agent":
                return service.writeAgentFile(draft.id, draft.text).andThen(() => agentView(draft.id));
            case "skill": {
                // The `SKILL.md` goes first: it makes a new skill, and each other file joins it.
                const paths = Object.keys(draft.files).sort((a, b) => (a === "SKILL.md" ? -1 : b === "SKILL.md" ? 1 : a.localeCompare(b)));
                return paths
                    .reduce<ResultAsync<unknown, CustomizationError>>(
                        (chain, path) => chain.andThen(() => service.writeSkillFile(draft.id, path, draft.files[path] ?? "")),
                        okAsync(undefined),
                    )
                    .andThen(() => skillView(draft.id));
            }
            case "template": {
                const paths = Object.keys(draft.files).sort((a, b) => (a === "TEMPLATE.md" ? -1 : b === "TEMPLATE.md" ? 1 : a.localeCompare(b)));
                return paths
                    .reduce<ResultAsync<unknown, CustomizationError>>(
                        (chain, path) => chain.andThen(() => service.writeTemplateFile(draft.id, path, draft.files[path] ?? "")),
                        okAsync(undefined),
                    )
                    .andThen(() => templateView(draft.id, undefined));
            }
            case "mcp-server":
                return service
                    .addMcp(draft.id, { type: "http", url: draft.url, approval: draft.approval, auth: draft.auth, headers: draft.auth === "headers" ? draft.headers : {} })
                    .andThen(() => mcpView(draft.id));
            default: {
                const _exhaustive: never = draft;
                return _exhaustive;
            }
        }
    };

    const setupView = (): ResultAsync<SetupView, CustomizationError> =>
        service.listAgents().map((agents): SetupView => ({
            roles: Object.fromEntries(agents.roles.flatMap((role) => (role.activeAgentId === null ? [] : [[role.role, role.activeAgentId]]))),
            agents: agents.agents.map((agent) => ({ id: agent.id, enabled: agent.enabled, ...agent.attachments })),
        }));

    const edit = (change: SetupChange): ResultAsync<unknown, CustomizationError> => {
        switch (change.kind) {
            case "attach":
                return service.attach(change.agent, change.attachment, change.name);
            case "detach":
                return service.detach(change.agent, change.attachment, change.name);
            case "role":
                return service.chooseRoleAgent(change.role, change.agent);
            case "enable":
                return change.item === "mcp" ? service.setMcpEnabled(change.id, change.enabled) : service.setAgentEnabled(change.id, change.enabled);
            default: {
                const _exhaustive: never = change;
                return _exhaustive;
            }
        }
    };

    return {
        targets: () => Promise.resolve([{ kind: "user" }]),
        list: (_session, _target, kind) =>
            fromService(
                kind === undefined
                    ? ResultAsync.combine([list("agent"), list("skill"), list("template"), list("mcp-server")]).map((lists) => lists.flat())
                    : list(kind),
            ),
        read: (_session, _target, item) => fromService(viewOf(item)),
        writeDraft: (_session, _target, draft) => fromService(write(draft)),
        // A file of the install is live when it resolves, thus a publish only refuses a draft with gaps.
        publish: (_session, _target, item) =>
            fromService(viewOf(item)).then((view) =>
                view.andThen((found): Result<ItemView, EditorRefusal> =>
                    found.status === "draft" ? err({ reason: "invalid", text: `The ${item.kind} ${item.id} has gaps. Fix them first.` }) : ok(found),
                ),
            ),
        // The install has one library, thus a copy is a clone of an agent under a new id, as `inflexa agent clone` makes.
        copy: (_session, from, _to, id) => {
            if (from.item.kind !== "agent") return Promise.resolve(err({ reason: "invalid", text: `Inflexa local has one library, thus it copies only an agent, not a ${from.item.kind}.` }));
            if (id === undefined || id === from.item.id) return Promise.resolve(err({ reason: "conflict", text: "A copy in the one library of Inflexa local needs a new id." }));
            return fromService(service.cloneAgent(from.item.id, id).andThen(() => agentView(id)));
        },
        remove: (_session, _target, item) => {
            switch (item.kind) {
                case "agent":
                    return fromService(service.removeAgent(item.id));
                case "skill":
                    return fromService(service.removeSkill(item.id));
                case "template":
                    return fromService(service.removeTemplate(item.id, { version: item.version }).map(() => undefined));
                case "mcp-server":
                    return fromService(service.removeMcp(item.id));
                default: {
                    const _exhaustive: never = item.kind;
                    return _exhaustive;
                }
            }
        },
        editSetup: (_session, _target, change) => fromService(edit(change).andThen(() => setupView())),
        setupLink: () => undefined,
    };
}
