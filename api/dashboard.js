// api/dashboard.js
// Everything the student dashboard shows, for the one student whose login code
// is sent. The Airtable token never reaches the browser, and nothing is returned
// without a valid login code: never add a way to read a table directly.
// With view "leaderboard", returns that student's school leaderboard instead.

const BASE_ID = "appEikovLHpe11LB2";
const LOGIN_CODE = /^[A-Z0-9]{6}$/;
const RECORD_ID = /^rec[A-Za-z0-9]{14}$/;

const CONFIG_FIELDS = [
  "Primary Color", "Secondary Color", "Layout Order",
  "Show Points", "Show Progress Bar", "Show Tasks", "Show Rewards",
  "Points Label", "Progress Label", "Tasks Label", "Rewards Label"
];
const TASK_FIELDS = ["Task Name", "Task Code", "Points", "Task Instructions"];

async function airtable(path) {
  const res = await fetch(`https://api.airtable.com/v0/${BASE_ID}/${path}`, {
    headers: { Authorization: `Bearer ${process.env.AIRTABLE_TOKEN}` }
  });
  if (!res.ok) throw new Error(`Airtable error ${res.status} for ${path.split("?")[0]}`);
  return res.json();
}

async function listRecords(table, formula) {
  const records = [];
  let offset;
  do {
    const query = new URLSearchParams();
    if (formula) query.set("filterByFormula", formula);
    if (offset) query.set("offset", offset);
    const page = await airtable(`${encodeURIComponent(table)}?${query}`);
    records.push(...page.records);
    offset = page.offset;
  } while (offset);
  return records;
}

// The student's submissions, in the order they are linked (oldest first).
async function listSubmissions(ids) {
  const found = new Map();
  for (let i = 0; i < ids.length; i += 50) {
    const formula = `OR(${ids.slice(i, i + 50).map(id => `RECORD_ID() = "${id}"`).join(", ")})`;
    (await listRecords("Submissions", formula)).forEach(r => found.set(r.id, r));
  }
  return ids.map(id => found.get(id)).filter(Boolean);
}

// The students of one school who have points, most points first, as first name
// and last initial. Classmates' full names and login codes are never sent.
async function schoolLeaderboard(student, school) {
  const schoolName = JSON.stringify(school.fields["School Name"] || "");
  const classmates = (await listRecords("Students", `{School} = ${schoolName}`)).filter(({ id, fields }) =>
    id === student.id || (fields["ATT Status"] !== "Opted out" && !/SAMPLE/i.test(fields["Student Name"] || "")));
  const points = r => r.fields["Point Balance (Live)"] || 0;
  const scored = classmates.filter(r => points(r) > 0);
  return {
    students: scored
      .map(r => ({ name: shortName(r.fields["Student Name"]), points: points(r), you: r.id === student.id }))
      .sort((a, b) => b.points - a.points || a.name.localeCompare(b.name)),
    notScored: classmates.length - scored.length
  };
}

// "Vanesa Lares Martinez" becomes "Vanesa M."
function shortName(fullName) {
  const words = (fullName || "").trim().split(/\s+/).filter(w => !/^(jr|sr|ii|iii|iv)\.?$/i.test(w));
  if (words.length < 2) return words[0] || "Student";
  return `${words[0]} ${words[words.length - 1].charAt(0).toUpperCase()}.`;
}

function pick(fields, names) {
  return Object.fromEntries(names.filter(n => fields[n] !== undefined).map(n => [n, fields[n]]));
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }
  if (!process.env.AIRTABLE_TOKEN) {
    res.status(500).json({ error: "Server misconfigured: AIRTABLE_TOKEN is not set" });
    return;
  }

  let code = "";
  let view = "";
  try {
    code = String((req.body && req.body.code) || "").trim().toUpperCase();
    view = (req.body && req.body.view) || "";
  } catch (err) {
    // Not valid JSON: treated as a missing code.
  }
  if (!LOGIN_CODE.test(code)) {
    res.status(404).json({ error: "Login code not found" });
    return;
  }

  try {
    const [student] = await listRecords("Students", `{Login Code} = "${code}"`);
    if (!student) {
      res.status(404).json({ error: "Login code not found" });
      return;
    }

    const fields = student.fields;
    const schoolId = (fields["School"] || [])[0];
    const submissionIds = (fields["Submissions"] || []).filter(id => RECORD_ID.test(id));

    if (view === "leaderboard") {
      if (!schoolId) {
        res.status(200).json({ students: [], notScored: 0 });
        return;
      }
      const studentSchool = await airtable(`Schools/${encodeURIComponent(schoolId)}`);
      res.status(200).json(await schoolLeaderboard(student, studentSchool));
      return;
    }

    // The dashboard still works if the school or its settings can't be read.
    // If the tasks can't be read, tasks is null and only that section says so.
    const [school, config, tasks] = await Promise.all([
      schoolId ? airtable(`Schools/${encodeURIComponent(schoolId)}`).catch(logAndSkip) : null,
      listRecords("Dashboard Config").then(r => r[0] || null).catch(logAndSkip),
      Promise.all([
        listRecords("Tasks", `AND({Status} = "Open", {Availability} = "Available")`),
        listSubmissions(submissionIds)
      ]).catch(logAndSkip)
    ]);

    res.status(200).json({
      student: {
        name: fields["Student Name"] || "",
        loginCode: code,
        points: fields["Point Balance (Live)"] || 0,
        school: ((school && school.fields["School Name"]) || "").trim(),
        leaderboardUrl: (school && school.fields["Leaderboard Link"]) || ""
      },
      config: config && pick(config.fields, CONFIG_FIELDS),
      tasks: tasks && tasks[0].map(t => ({ id: t.id, fields: pick(t.fields, TASK_FIELDS) })),
      submissions: tasks ? tasks[1].map(s => ({ tasks: s.fields["Task"] || [], status: s.fields["Status"] || "Pending" })) : []
    });
  } catch (err) {
    console.error(err);
    res.status(502).json({ error: "Failed to reach Airtable" });
  }
};

function logAndSkip(err) {
  console.error(err);
  return null;
}
