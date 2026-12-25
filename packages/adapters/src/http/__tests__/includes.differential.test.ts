import { describe, expect, it } from "vitest"
import { Predicate, type PredicateNode } from "@xonava/core/domain"
import { harness, json, type Policy, type Row } from "./includeFixture"

/**
 * An include must return exactly what the caller gets by reading the included entities separately through their own
 * handlers: the same rows, the same fields, nothing more. The oracle here is the target's own detail and list handlers.
 */
type Variant = { readonly label: string; readonly policy: Policy }
const rowVariants = (deny: string): Variant[] => [
  { label: "all rows", policy: {} },
  { label: `not ${deny}`, policy: { rows: Predicate.neq("id", deny) as PredicateNode } },
  { label: "no read policy", policy: { noRead: true } },
]
const fieldVariants = (allow: Record<string, "allow">): Variant[] => [
  { label: "all fields", policy: {} },
  { label: "field allowlist", policy: { fields: allow } },
]
const combine = (rows: Variant[], fields: Variant[]) => rows.flatMap((row) => fields.map((field) => ({ label: `${row.label}, ${field.label}`, policy: { ...row.policy, ...field.policy } as Policy })))

const orgs = combine(rowVariants("o1"), fieldVariants({ id: "allow", name: "allow" }))
const posts = combine(rowVariants("p2"), fieldVariants({ id: "allow", authorId: "allow", title: "allow" }))
const users = combine(rowVariants("u2"), fieldVariants({ id: "allow", name: "allow", orgId: "allow" }))

describe("include equals separate authorized reads", () => {
  for (const tenantId of ["t1", "t2"]) {
    for (const org of orgs) for (const post of posts) for (const user of users) {
      it(`${tenantId}: org(${org.label}) post(${post.label}) user(${user.label})`, async () => {
        const h = harness({ tenantId, policies: { organization: org.policy, post: post.policy, user: user.policy } })
        const response = await h.handlers.user.list(h.get("/users?include=org,posts,posts.author&pageSize=50"))
        // A caller who may read none of an entity is refused by its own routes, and by a list that includes it.
        if ([org, post, user].some(({ policy }) => policy.noRead)) {
          const separate = await Promise.all([h.handlers.organization.list(h.get("/organizations")), h.handlers.post.list(h.get("/posts")), h.handlers.user.list(h.get("/users"))])
          expect(separate.map(({ status }) => status)).toEqual([org, post, user].map(({ policy }) => policy.noRead ? 403 : 200))
          expect(response.status).toBe(403)
          return
        }
        const included = await json(response)
        const plain = await json(await h.handlers.user.list(h.get("/users?pageSize=50")))
        const separatePosts = (await json(await h.handlers.post.list(h.get("/posts?pageSize=50")))).rows as Row[]
        const readOrg = async (id: string) => { const response = await h.handlers.organization.detail(h.get(`/organizations/${id}`), { id }); return response.status === 200 ? await json(response) : null }
        const readUser = async (id: string) => { const response = await h.handlers.user.detail(h.get(`/users/${id}`), { id }); return response.status === 200 ? await json(response) : null }

        expect(included.rows).toHaveLength(plain.rows.length)
        for (const [index, row] of (included.rows as Row[]).entries()) {
          const { org: includedOrg, posts: includedPosts, ...root } = row as Row & { org: unknown; posts: Row[] }
          expect(root).toEqual(plain.rows[index])
          const orgId = plain.rows[index].orgId as string | undefined
          expect(includedOrg).toEqual(orgId === undefined ? null : await readOrg(orgId))
          const expectedPosts = separatePosts.filter((candidate) => candidate.authorId === plain.rows[index].id)
          const withoutAuthor = includedPosts.map(({ author: _author, ...rest }) => rest)
          // A post's author is only reachable when the post exposes its key; the post list is the oracle for which posts exist.
          expect(withoutAuthor).toEqual(post.policy.fields && !Object.hasOwn(post.policy.fields, "authorId") ? [] : expectedPosts)
          for (const included of includedPosts) {
            const authorId = included.authorId as string | undefined
            expect(included.author).toEqual(authorId === undefined ? null : await readUser(authorId))
          }
        }
      })
    }
  }
})
