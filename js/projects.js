(function () {
    var API_URL = "https://projects-api.trailin.ca/projects.json";
    var projectsCol = document.getElementById("projects-col");
    var socialCol = document.getElementById("social-col");
    var listEl = document.getElementById("projects-list");

    if (!projectsCol || !socialCol || !listEl) {
        return;
    }

    function hideProjects() {
        projectsCol.style.display = "none";
        socialCol.className = "col-md-12 footer-col";
    }

    fetch(API_URL, { headers: { Accept: "application/json" } })
        .then(function (res) {
            if (!res.ok) {
                throw new Error("HTTP " + res.status);
            }
            return res.json();
        })
        .then(function (data) {
            var projects = data && Array.isArray(data.projects) ? data.projects : [];
            if (projects.length === 0) {
                hideProjects();
                return;
            }

            var fragment = document.createDocumentFragment();
            projects.forEach(function (project) {
                if (!project || typeof project.url !== "string" || !/^https:\/\//i.test(project.url)) {
                    return;
                }

                var link = document.createElement("a");
                link.href = project.url;
                link.className = "project-link";
                link.target = "_blank";
                link.rel = "noopener noreferrer";
                if (typeof project.description === "string" && project.description.trim()) {
                    link.title = project.description.trim();
                }

                var titleEl = document.createElement("span");
                titleEl.className = "project-link-title";
                titleEl.textContent = project.title || project.host;

                var hostEl = document.createElement("span");
                hostEl.className = "project-link-host";
                hostEl.textContent = project.host || project.url.replace(/^https:\/\//i, "");

                link.appendChild(titleEl);
                link.appendChild(hostEl);
                fragment.appendChild(link);
            });

            if (!fragment.childNodes.length) {
                hideProjects();
                return;
            }

            listEl.textContent = "";
            listEl.appendChild(fragment);
            projectsCol.style.display = "";
            socialCol.className = "col-md-6 footer-col";
        })
        .catch(function () {
            hideProjects();
        });
})();
