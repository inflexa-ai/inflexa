## Context

`currentUserActor` is the only source of a user actor. The kernel makes the QName `agent-user-{qnameSafe(id)}` from its id, and it writes `inflexa:email` when the actor has an email.

## Goals / Non-Goals

**Goals:**

- A document of a new analysis holds no email of the user in its agents.
- The id of one account is the same on each machine, and it stays when the email changes, unless the identity provider makes the subject from the email.

**Non-Goals:**

- A rewrite of the stored documents. A rewrite breaks the hash chain and the signature.
- The text that a user or a command puts into a document. `prov audit-phi` finds it.
- The author of a chat turn. It stays the email.

## Decisions

- The key is a hash of the subject, not the subject. An enterprise login can put an email inside the subject.
- The issuer is not part of the key. A subject is unique inside one issuer, and a build of the cli has one issuer (`INFLEXA_AUTH0_DOMAIN`). A change of the issuer thus needs a new decision.
- The hash has no salt. A salt for each machine gives one account a different agent on each machine. A reader who has the subject, or who can guess it, can confirm it, thus the id is a pseudonym and not an anonymous value. An identity provider can make the subject from the email or from a login name. `prov export --deidentify` with no `--actor-id` hashes the id again, thus the label still comes from the subject. A chosen `--actor-id` gives a label that does not, when the document has one user agent. With more than one, its suffix is a hash of the earlier id.
- 16 hexadecimal digits are 64 bits. A document holds few persons, thus a collision is not a practical risk.
- No link connects the old agent and the new agent of one person. Such a link puts the email beside the opaque id.

## Risks / Trade-offs

- An old analysis shows more than one user agent for one person after the next action. `prov export --deidentify` removes the email of the old agent. With more than one user agent, `--actor-id <id>` adds a suffix to the id for each agent.
- The id is for one account. A person who signs in with two accounts that are not linked has two agents, also when both have the same email.
- A session with an email and no subject was a user before, and it is anonymous now. OpenID Connect requires the subject in each ID token, thus a real session has one.
