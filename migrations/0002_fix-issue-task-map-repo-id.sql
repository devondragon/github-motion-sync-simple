-- Migration number: 0002 	 2026-12-09T00:00:00.000Z
-- Repairs issue_task_map rows written before the #29 fix, which stored the
-- Motion project ID in github_repo_id. repo_project_map maps each GitHub repo
-- to its Motion project, so a bad row's value can be traced back to the repo.
-- The GitHub repo ID is copied as stored, so it keeps the same format as the
-- rows the Worker writes. Rows with no matching repo mapping are left as they
-- are. Running this again changes nothing, because no repo_project_map row has
-- a GitHub repo ID as its motion_project_id.
UPDATE issue_task_map
SET github_repo_id = (
    SELECT r.github_repo_id
    FROM repo_project_map r
    WHERE r.motion_project_id = issue_task_map.github_repo_id
      AND r.github_user_id = issue_task_map.github_user_id
)
WHERE EXISTS (
    SELECT 1
    FROM repo_project_map r
    WHERE r.motion_project_id = issue_task_map.github_repo_id
      AND r.github_user_id = issue_task_map.github_user_id
);
