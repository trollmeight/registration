import * as core from "@actions/core";
import * as github from "@actions/github";

const allowedrecords = new Set([
  "A",
  "AAAA",
  "CNAME",
  "MX",
  "TXT",
  "NS",
  "SRV",
  "DS",
]);

function validatedomaintemplate(data) {
  const errors = [];

  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return ["Root must be a JSON object."];
  }

  if (!data.owner || typeof data.owner !== "object") {
    errors.push("Missing or invalid 'owner' object.");
  } else {
    for (const field of ["username", "email", "repo"]) {
      if (typeof data.owner[field] !== "string" || data.owner[field].trim() === "") {
        errors.push(`owner.${field} must be a non-empty string.`);
      }
    }
  }

  if (!data.records || typeof data.records !== "object" || Array.isArray(data)) {
    errors.push("Missing or invalid 'records' object.");
  } else {
    const keys = Object.keys(data.records);
    if (keys.length === 0) {
      errors.push("The 'records' object must contain at least one DNS record type.");
    }
    for (const key of keys) {
      if (!allowedrecords.has(key)) {
        errors.push(`Unsupported record type: ${key}.`);
      }
    }
  }

  if (typeof data.proxied !== "boolean") {
    errors.push("The 'proxied' field must be a boolean.");
  }

  return errors;
}

function geterrorcomment(issues) {
  const list = issues.map((item) => `- ${item}`).join("\n");
  return `# >> Hello there! :wave:

You've successfully made a pull request, but our automated system noticed errors in your code.
> [!NOTE]
> Our automated systems are still a work in progress. If you have checked that your JSON file is correct, please contact a maintainer.

${list}`;
}

function getsuccesscomment() {
  return `# >> Hello there! :wave:

Congratulations! You've successfully made a pull request on our repository! As you wait for a maintainer to merge your pull request, please check over the following:

1. Ensure that your project doesn't violate any of the guidelines stated in our [Terms of Service](https://is-not.cool/tos.html); otherwise, it may be denied.

2. If you're using Nameserver (NS) records, make sure that you provide a valid reason for why you will be using them.

3. If you start spamming maintainers to merge your pull request, it may be denied.

If you need any further support, join our [Discord server](https://discord.gg/ZtcFe2s7St).`;
}

async function run() {
  const token = core.getInput("github-token", { required: true });
  const octokit = github.getOctokit(token);
  const { owner, repo } = github.context.repo;

  const workflowrun = github.context.payload.workflow_run;
  const pullrequest = workflowrun?.pull_requests?.[0];

  if (!pullrequest) {
    core.info("No associated pull request found.");
    return;
  }

  const prnumber = pullrequest.number;
  const headsha = pullrequest.head.sha;

  const { data: checkdata } = await octokit.rest.checks.listForRef({
    owner,
    repo,
    ref: headsha,
    per_page: 100,
  });

  const completedruns = checkdata.check_runs.filter((item) => item.status === "completed");
  const getstatus = (names) => {
    const matched = completedruns.filter((item) => names.includes(item.name));
    if (matched.length === 0) return null;
    return matched.every((item) => item.conclusion === "success") ? "pass" : "fail";
  };

  const checkstatus = getstatus(["DNSControl check", "check"]);
  const validationstatus = getstatus(["DNS", "JSON"]);
  const publishstatus = getstatus(["Publish"]);

  const { data: files } = await octokit.rest.pulls.listFiles({
    owner,
    repo,
    pull_number: prnumber,
  });

  const domainjsonfiles = files.filter(
    (f) => f.filename.startsWith("domains/") && f.filename.endsWith(".json") && f.status !== "removed"
  );

  const issues = [];

  if (domainjsonfiles.length === 0) {
    issues.push("No JSON file was found in the `domains/` directory.");
  }

  for (const file of domainjsonfiles) {
    const { data: contentresp } = await octokit.rest.repos.getContent({
      owner,
      repo,
      path: file.filename,
      ref: headsha,
    });

    if (!("content" in contentresp) || !contentresp.content) {
      issues.push(`\`${file.filename}\`: Could not read file content.`);
      continue;
    }

    try {
      const parsed = JSON.parse(Buffer.from(contentresp.content, "base64").toString("utf8"));
      const errs = validatedomaintemplate(parsed);
      if (errs.length > 0) {
        issues.push(`\`${file.filename}\`: ${errs.join(" ")}`);
      }
    } catch (err) {
      issues.push(`\`${file.filename}\`: Invalid JSON (${err.message}).`);
    }
  }

  if (checkstatus === "fail") {
    issues.push("The **Check** workflow failed.");
  }
  if (validationstatus === "fail") {
    issues.push("The **Validation** workflow failed.");
  }
  if (publishstatus === "fail") {
    issues.push("The **Publish** workflow failed.");
  }

  const labelstoadd = [];
  const labelstoremove = [];

  const applypair = (name, status) => {
    if (status === "pass") {
      labelstoadd.push(`${name} pass`);
      labelstoremove.push(`${name} fail`);
    } else if (status === "fail") {
      labelstoadd.push(`${name} fail`);
      labelstoremove.push(`${name} pass`);
    }
  };

  applypair("check", checkstatus);
  applypair("validation", validationstatus);
  applypair("publish", publishstatus);

  const haserrors = issues.length > 0;
  const allchecksready = checkstatus === "pass" && validationstatus === "pass";

  if (haserrors) {
    labelstoadd.push("awaiting user response");
  } else if (allchecksready) {
    labelstoremove.push("awaiting user response");
  }

  if (labelstoadd.length > 0) {
    await octokit.rest.issues.addLabels({
      owner,
      repo,
      issue_number: prnumber,
      labels: labelstoadd,
    });
  }

  for (const label of labelstoremove) {
    try {
      await octokit.rest.issues.removeLabel({
        owner,
        repo,
        issue_number: prnumber,
        name: label,
      });
    } catch (err) {
      if (err.status !== 404) throw err;
    }
  }

  if (haserrors) {
    await octokit.rest.issues.createComment({
      owner,
      repo,
      issue_number: prnumber,
      body: geterrorcomment(issues),
    });
  } else if (allchecksready) {
    await octokit.rest.issues.createComment({
      owner,
      repo,
      issue_number: prnumber,
      body: getsuccesscomment(),
    });
  }
}

run().catch((error) => {
  core.setFailed(error.message);
});
