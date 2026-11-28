# Atlantic Race Tracker: free hosting on GitHub

1. Create a free GitHub account (github.com) and a new PUBLIC repository (any name, e.g. `atlantic-tracker`).
2. On the repo page choose Add file > Upload files, drag in everything from this folder
   (package.json, config.json, src, web; NOT update.yml.txt) and commit.
3. Add file > Create new file. Name it exactly `.github/workflows/update.yml`
   (typing the slashes makes the folders). Paste the contents of update.yml.txt and commit.
4. Settings > Pages > Build and deployment > Source: choose "GitHub Actions".
5. Actions tab > "Update tracker site" > Run workflow. The first run takes 5-15 minutes.
6. Your site is at https://<your-username>.github.io/<repo-name>/ and then updates itself every 4 hours.
