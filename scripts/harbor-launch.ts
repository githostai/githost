// Makes the Project "Harbor launch" in harbor on a seeded demo (githost's scripts/demo-team.ts), with the
// issues the agents' statuses name, in the order work on them matters, each with a Status. The seed has no
// Project, so without one Home's What comes first has nothing to show. Run again, it changes nothing.
//
//   SESSION=<mara's session> node harbor-launch.ts <base>
const base = process.argv[2] ?? "http://127.0.0.1:8823";
const session = process.env.SESSION;
if (session === undefined)
  throw new Error(
    "SESSION: node scripts/demo-signin.ts <base>, in a githost checkout",
  );
const REPO = { owner: "harbor", name: "host" };
const TITLE = "Harbor launch";
const STATUSES = ["In Progress", "In Progress", "In Progress", "Todo"];

async function gql<T>(
  query: string,
  variables: Record<string, unknown> = {},
): Promise<T> {
  const r = await fetch(`${base}/api/graphql`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${session}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ query, variables }),
  });
  const got = (await r.json()) as { data?: T; errors?: unknown };
  if (got.data === undefined || got.data === null || got.errors !== undefined)
    throw new Error(`${String(r.status)} ${JSON.stringify(got.errors ?? got)}`);
  return got.data;
}

const { organization } = await gql<{
  organization: {
    id: string;
    projectsV2: { nodes: { number: number; title: string }[] };
  };
}>(
  `query($o: String!) { organization(login: $o) { id projectsV2(first: 50) { nodes { number title } } } }`,
  { o: REPO.owner },
);
const had = organization.projectsV2.nodes.find((p) => p.title === TITLE);
if (had !== undefined) {
  console.log(
    `there already: ${base}/orgs/${REPO.owner}/projects/${String(had.number)}`,
  );
  process.exit(0);
}
const { repository } = await gql<{
  repository: {
    id: string;
    issues: { nodes: { id: string; number: number; title: string }[] };
  };
}>(
  `query($o: String!, $n: String!) { repository(owner: $o, name: $n) { id issues(first: 100, states: [OPEN]) { nodes { id number title } } } }`,
  { o: REPO.owner, n: REPO.name },
);
// Open issues, lowest number first: the seed files what the launch rests on first.
const issues = [...repository.issues.nodes]
  .sort((a, b) => a.number - b.number)
  .slice(0, 12);
const { createProjectV2 } = await gql<{
  createProjectV2: { projectV2: { id: string; number: number } };
}>(
  `mutation($i: CreateProjectV2Input!) { createProjectV2(input: $i) { projectV2 { id number } } }`,
  {
    i: { ownerId: organization.id, title: TITLE, repositoryId: repository.id },
  },
);
const project = createProjectV2.projectV2;
const { node } = await gql<{
  node: {
    field: { id: string; options: { id: string; name: string }[] } | null;
  };
}>(
  `query($id: ID!) { node(id: $id) { ... on ProjectV2 { field(name: "Status") { ... on ProjectV2SingleSelectField { id options { id name } } } } } }`,
  { id: project.id },
);
// One at a time: an added item goes last, so this order is the Project's.
for (const [i, issue] of issues.entries()) {
  const { addProjectV2ItemById } = await gql<{
    addProjectV2ItemById: { item: { id: string } };
  }>(
    `mutation($i: AddProjectV2ItemByIdInput!) { addProjectV2ItemById(input: $i) { item { id } } }`,
    { i: { projectId: project.id, contentId: issue.id } },
  );
  const want = STATUSES[i] ?? "Todo";
  const option = node.field?.options.find(
    (o) => o.name.toLowerCase() === want.toLowerCase(),
  );
  if (node.field !== null && option !== undefined)
    await gql(
      `mutation($i: UpdateProjectV2ItemFieldValueInput!) { updateProjectV2ItemFieldValue(input: $i) { projectV2Item { id } } }`,
      {
        i: {
          projectId: project.id,
          itemId: addProjectV2ItemById.item.id,
          fieldId: node.field.id,
          value: { singleSelectOptionId: option.id },
        },
      },
    );
  else console.error(`no Status "${want}" for #${String(issue.number)}`);
  console.log(
    `${String(i + 1)}. #${String(issue.number)} ${issue.title}: ${want}`,
  );
}
console.log(`${base}/orgs/${REPO.owner}/projects/${String(project.number)}`);
