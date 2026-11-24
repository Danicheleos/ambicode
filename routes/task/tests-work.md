# Work brief: failing tests first
Run commands from the repository: `cd {repo}`.
- The brief below holds the plan's opening and closing sections and the iterations to do, in order. Write the tests the plan names for those iterations and none it does not name.
- Check command, once over the new test files: `{cli} check --task {task} --name <key> --file <file> (repeat --file per file) --phase red`, with a `test key` from `checks.runnable` below (one that runs those files; `check` refuses any other key in the red phase). Files in several projects run once per project, each run counting toward the step's limit.
- Last call: `{cli} route next --task {task}`.

<request>
{request}
</request>
