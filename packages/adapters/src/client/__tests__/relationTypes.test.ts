import { describe, expect, expectTypeOf, it } from "vitest"
import { defineEntity, type CompiledEntityDefinition, type RelationTo } from "@xonava/core/entity"
import type { FieldDescriptor } from "@xonava/core/persistence"
import { bindings } from "../../openapi/__tests__/openapiFixtures"
import { createCrudClient, type CrudGetResult, type CrudListResult, type CrudPage, type CrudRecord, type CrudRelationMany, type CrudRelationOne } from "../index"
import { fakeFetch, json } from "./clientFixtures"

// Rows. Author <- Post <- Comment, with cycles back (Author.posts / Post.author, Post.comments / Comment.post) and a one-to-one.
type AuthorRow = { id: string; tenantId: string; name: string }
type ProfileRow = { id: string; tenantId: string; authorId: string; bio: string | null }
type PostRow = { id: string; tenantId: string; authorId: string; title: string }
type CommentRow = { id: string; tenantId: string; postId: string; body: string }

// A cycle cannot be inferred through explicit row types, so each definition names its relations in a type (which may refer to
// itself) and passes it as the eighth type argument, the include allowlists as the ninth.
type AuthorRelations = { readonly posts: RelationTo<"one-to-many", PostDefinition, "id">; readonly profile: RelationTo<"one-to-one", ProfileDefinition, "id"> }
type PostRelations = { readonly author: RelationTo<"many-to-one", AuthorDefinition, "authorId">; readonly comments: RelationTo<"one-to-many", CommentDefinition, "id"> }
type CommentRelations = { readonly post: RelationTo<"many-to-one", PostDefinition, "postId"> }
type AuthorIncludes = { readonly list: readonly ["posts"]; readonly detail: readonly ["posts", "profile", "posts.comments", "posts.author", "posts.comments.post"] }
type PostIncludes = { readonly list: readonly ["author", "comments"]; readonly detail: readonly ["author", "comments"] }
type CommentIncludes = { readonly detail: readonly ["post"] }

type AuthorDefinition = CompiledEntityDefinition<AuthorRow, AuthorRow, Partial<AuthorRow>, AuthorRow, AuthorRow, unknown, unknown, AuthorRelations, AuthorIncludes>
type ProfileDefinition = CompiledEntityDefinition<ProfileRow>
type PostDefinition = CompiledEntityDefinition<PostRow, PostRow, Partial<PostRow>, PostRow, PostRow, unknown, unknown, PostRelations, PostIncludes>
type CommentDefinition = CompiledEntityDefinition<CommentRow, CommentRow, Partial<CommentRow>, CommentRow, CommentRow, unknown, unknown, CommentRelations, CommentIncludes>

const FIELD: FieldDescriptor = { type: "string" }
const base = { entityScope: { kind: "tenant" }, policy: { skipCapabilityCheck: true }, cache: false, audit: false, routes: { create: false, update: false, delete: false } } as const
const entity = <TRow>(name: string, fields: readonly (keyof TRow & string)[]) => ({ name, primaryKey: "id" as keyof TRow & string, tenantField: "tenantId" as keyof TRow & string, fields: Object.fromEntries(["tenantId", ...fields].map((field) => [field, FIELD])) as Record<keyof TRow & string, FieldDescriptor> })

const author: AuthorDefinition = defineEntity<AuthorRow, AuthorRow, Partial<AuthorRow>, AuthorRow, AuthorRow, unknown, unknown, AuthorRelations, AuthorIncludes>({
  moduleKey: "blog.author", ...base, entity: entity<AuthorRow>("author", ["id", "name"]),
  relations: { posts: { kind: "one-to-many", target: () => post, localKey: "id", targetKey: "authorId" }, profile: { kind: "one-to-one", target: () => profile, localKey: "id", targetKey: "authorId" } },
  includes: { list: ["posts"], detail: ["posts", "profile", "posts.comments", "posts.author", "posts.comments.post"] },
})
const profile: ProfileDefinition = defineEntity<ProfileRow>({ moduleKey: "blog.profile", ...base, entity: entity<ProfileRow>("profile", ["id", "authorId", "bio"]) })
const post: PostDefinition = defineEntity<PostRow, PostRow, Partial<PostRow>, PostRow, PostRow, unknown, unknown, PostRelations, PostIncludes>({
  moduleKey: "blog.post", ...base, entity: entity<PostRow>("post", ["id", "authorId", "title"]),
  relations: { author: { kind: "many-to-one", target: () => author, localKey: "authorId", targetKey: "id" }, comments: { kind: "one-to-many", target: () => comment, localKey: "id", targetKey: "postId" } },
  includes: { list: ["author", "comments"], detail: ["author", "comments"] },
})
const comment: CommentDefinition = defineEntity<CommentRow, CommentRow, Partial<CommentRow>, CommentRow, CommentRow, unknown, unknown, CommentRelations, CommentIncludes>({
  moduleKey: "blog.comment", ...base, entity: entity<CommentRow>("comment", ["id", "postId", "body"]),
  relations: { post: { kind: "many-to-one", target: () => post, localKey: "postId", targetKey: "id" } },
  includes: { detail: ["post"] },
})

const resource = <TDefinition>(definition: TDefinition, path: string, moduleKey: string) => ({ definition, routeBindings: bindings(path, ["list", "detail"], {}, moduleKey) })
const noFetch = fakeFetch(json({}))
const client = createCrudClient(
  { authors: resource(author, "/authors", "blog.author"), posts: resource(post, "/posts", "blog.post"), comments: resource(comment, "/comments", "blog.comment"), profiles: resource(profile, "/profiles", "blog.profile") } as never as {
    authors: { definition: AuthorDefinition; routeBindings: ReturnType<typeof bindings> }
    posts: { definition: PostDefinition; routeBindings: ReturnType<typeof bindings> }
    comments: { definition: CommentDefinition; routeBindings: ReturnType<typeof bindings> }
    profiles: { definition: ProfileDefinition; routeBindings: ReturnType<typeof bindings> }
  },
  { baseUrl: "https://api.test", fetch: noFetch.fetch },
)
const ID = "a-1"

type Ok<TResult> = TResult extends { readonly ok: true; readonly data: infer TData } ? TData : never
const getAuthor = () => client.authors.get(ID, { include: ["posts", "profile"] })
const getPosts = () => client.posts.get(ID, { include: ["author", "comments"] })

describe("typed relations", () => {
  it("types a to-many relation as the target's readable records", () => {
    type Data = Ok<Awaited<ReturnType<typeof getAuthor>>>
    expectTypeOf<Data["posts"]>().toEqualTypeOf<CrudRelationMany<PostRow>>()
    expectTypeOf<Data["posts"][number]["title"]>().toEqualTypeOf<string | undefined>()
    expectTypeOf<Data["name"]>().toEqualTypeOf<string | undefined>()
  })

  it("types a one-to-one relation as the target's record or null", () => {
    type Data = Ok<Awaited<ReturnType<typeof getAuthor>>>
    expectTypeOf<Data["profile"]>().toEqualTypeOf<CrudRelationOne<ProfileRow>>()
    expectTypeOf<Data["profile"]>().toEqualTypeOf<CrudRecord<ProfileRow> | null>()
  })

  it("types a many-to-one relation as the target's record or null", () => {
    type Data = Ok<Awaited<ReturnType<typeof getPosts>>>
    expectTypeOf<Data["author"]>().toEqualTypeOf<CrudRelationOne<AuthorRow>>()
    expectTypeOf<Data["comments"]>().toEqualTypeOf<CrudRelationMany<CommentRow>>()
  })

  it("carries only the relations asked for", () => {
    const one = () => client.authors.get(ID, { include: ["posts"] })
    type Data = Ok<Awaited<ReturnType<typeof one>>>
    expectTypeOf<Data>().toHaveProperty("posts")
    expectTypeOf<Data>().not.toHaveProperty("profile")
    const none = () => client.authors.get(ID)
    expectTypeOf<Awaited<ReturnType<typeof none>>>().toEqualTypeOf<CrudGetResult<AuthorRow>>()
    const empty = () => client.authors.get(ID, { include: [] })
    expectTypeOf<Awaited<ReturnType<typeof empty>>>().toEqualTypeOf<CrudGetResult<AuthorRow>>()
  })

  it("types a list with the list route's allowlist", () => {
    const list = () => client.authors.list({}, { include: ["posts"] })
    type Page = Ok<Awaited<ReturnType<typeof list>>>
    expectTypeOf<Page>().toExtend<CrudPage<AuthorRow, { posts: CrudRelationMany<PostRow> }>>()
    expectTypeOf<Page["rows"][number]["posts"]>().toEqualTypeOf<CrudRelationMany<PostRow>>()
    expectTypeOf<Awaited<ReturnType<typeof list>>>().toEqualTypeOf<CrudListResult<AuthorRow, { readonly posts: CrudRelationMany<PostRow> }>>()
  })

  it("follows a cycle only as far as the path goes", () => {
    const cyclic = () => client.authors.get(ID, { include: ["posts", "posts.author", "posts.comments", "posts.comments.post"] })
    type Data = Ok<Awaited<ReturnType<typeof cyclic>>>
    // Author -> posts -> author is the cycle back to Author; the nested author has no relations of its own because none was asked for.
    expectTypeOf<Data["posts"][number]["author"]>().toEqualTypeOf<CrudRecord<AuthorRow> | null>()
    expectTypeOf<Data["posts"][number]["comments"][number]["post"]>().toEqualTypeOf<CrudRecord<PostRow> | null>()
    expectTypeOf<Data["posts"][number]["author"]>().not.toHaveProperty("posts")
  })

  it("types nested paths down to the depth the allowlist reaches", () => {
    const nested = () => client.authors.get(ID, { include: ["posts", "posts.comments"] })
    type Data = Ok<Awaited<ReturnType<typeof nested>>>
    expectTypeOf<Data["posts"][number]["comments"]>().toEqualTypeOf<CrudRelationMany<CommentRow>>()
    expectTypeOf<Data["posts"][number]["comments"][number]["body"]>().toEqualTypeOf<string | undefined>()
    expectTypeOf<Data["posts"][number]>().not.toHaveProperty("author")
    const deep = () => client.authors.get(ID, { include: ["posts", "posts.comments", "posts.comments.post"] })
    type Deep = Ok<Awaited<ReturnType<typeof deep>>>
    expectTypeOf<Deep["posts"][number]["comments"][number]["post"]>().toEqualTypeOf<CrudRecord<PostRow> | null>()
    // Sibling paths merge into one record.
    const siblings = () => client.authors.get(ID, { include: ["posts", "posts.author", "posts.comments"] })
    type Both = Ok<Awaited<ReturnType<typeof siblings>>>["posts"][number]
    expectTypeOf<Both>().toHaveProperty("author")
    expectTypeOf<Both>().toHaveProperty("comments")
  })

  it("refuses at compile time what the route does not allowlist", () => {
    // The checks run only as types; nothing is sent.
    const refused = (): void => {
      // @ts-expect-error not a relation
      void client.authors.get(ID, { include: ["nope"] })
      // @ts-expect-error a relation of the target, not of the author
      void client.authors.get(ID, { include: ["author"] })
      // @ts-expect-error profile is allowlisted for detail only, not for list
      void client.authors.list({}, { include: ["profile"] })
      // @ts-expect-error nested paths follow the allowlist: comments.post is not listed on the post's own routes
      void client.posts.get(ID, { include: ["comments.post"] })
      // @ts-expect-error a list that allowlists nothing accepts no include
      void client.comments.list({}, { include: ["post"] })
      // @ts-expect-error a definition without relations accepts no include
      void client.profiles.get(ID, { include: ["author"] })
      // @ts-expect-error one bad path among good ones
      void client.authors.get(ID, { include: ["posts", "posts.nope"] })
      // @ts-expect-error the wrong case
      void client.authors.get(ID, { include: ["Posts"] })
      // @ts-expect-error a string that is not a literal cannot be checked against the allowlist
      void client.authors.get(ID, { include: ["posts", "x".repeat(2)] as string[] })
    }
    void refused
    expect(true).toBe(true)
  })

  it("keeps the explicit type argument as an override that never rescues a typed read", () => {
    const overridden = () => client.profiles.get<{ owner: CrudRelationOne<AuthorRow> }>(ID, { include: ["owner"] })
    type Data = Ok<Awaited<ReturnType<typeof overridden>>>
    expectTypeOf<Data["owner"]>().toEqualTypeOf<CrudRelationOne<AuthorRow>>()
    // Without the argument, a path outside the allowlist is still an error.
    // @ts-expect-error no override named, no allowlist
    void (() => client.profiles.get(ID, { include: ["owner"] }))
    expect(true).toBe(true)
  })
})

describe("relation types inferred from the definition", () => {
  // Without explicit type arguments the relations and the allowlist are inferred, cycles included: the thunk return types carry the targets.
  const organization = defineEntity({ moduleKey: "t.org", ...base, entity: { name: "org", primaryKey: "id", tenantField: "tenantId", fields: { id: FIELD, tenantId: FIELD, name: FIELD } } })
  const user = defineEntity({
    moduleKey: "t.user", ...base,
    entity: { name: "user", primaryKey: "id", tenantField: "tenantId", fields: { id: FIELD, tenantId: FIELD, orgId: FIELD } },
    relations: { org: { kind: "many-to-one", target: () => organization, localKey: "orgId", targetKey: "id" }, notes: { kind: "one-to-many", target: () => note, localKey: "id", targetKey: "userId" } },
    includes: { detail: ["org", "notes", "notes.user"] },
  })
  const note = defineEntity({
    moduleKey: "t.note", ...base,
    entity: { name: "note", primaryKey: "id", tenantField: "tenantId", fields: { id: FIELD, tenantId: FIELD, userId: FIELD } },
    relations: { user: { kind: "many-to-one", target: () => user, localKey: "userId", targetKey: "id" } },
  })
  const inferred = createCrudClient({ users: { definition: user, routeBindings: bindings("/users", ["list", "detail"], {}, "t.user") } }, { baseUrl: "https://api.test", fetch: noFetch.fetch })

  it("infers names, cardinality, targets and the allowlist, through a cycle", () => {
    const read = () => inferred.users.get(ID, { include: ["org", "notes", "notes.user"] })
    type Data = Ok<Awaited<ReturnType<typeof read>>>
    expectTypeOf<Data["org"]>().toEqualTypeOf<CrudRecord<{ id: unknown; tenantId: unknown; name: unknown }> | null>()
    expectTypeOf<Data["notes"][number]["user"]>().toEqualTypeOf<CrudRecord<{ id: unknown; tenantId: unknown; orgId: unknown }> | null>()
    // @ts-expect-error not allowlisted
    void (() => inferred.users.get(ID, { include: ["notes.org"] }))
    // @ts-expect-error list allowlists nothing
    void (() => inferred.users.list({}, { include: ["org"] }))
    expect(true).toBe(true)
  })
})

