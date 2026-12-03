// Command-line secrets, matching hosted Quiver's CLI-flag rule: values of credential flags in
// both "--flag value" and "--flag=value" forms, -p only after the MySQL family (elsewhere it is
// a port), and PGPASSWORD=.
import type { Attack } from "./bug-attacks.ts";

export const CLI_ATTACKS: Attack[] = [
  { id: "curl -u user:pass", input: "curl -u admin:hunter2 https://x.io", leaks: ["admin:hunter2", "hunter2"], keep: ["curl -u ", "https://x.io"] },
  { id: "--user value", input: "curl --user admin:hunter2 https://x.io", leaks: ["hunter2"], keep: ["--user "] },
  { id: "--user=value", input: "curl --user=admin:hunter2 https://x.io", leaks: ["hunter2"], keep: ["--user="] },
  { id: "--password value", input: "tool --password hunter2 --verbose", leaks: ["hunter2"], keep: ["--verbose"] },
  { id: "--password=value", input: "tool --password=hunter2", leaks: ["hunter2"] },
  { id: "--pass value", input: "tool --pass s3cret", leaks: ["s3cret"] },
  { id: "--token value", input: "gh --token t0kvalue api", leaks: ["t0kvalue"], keep: ["api"] },
  { id: "--token=value", input: "gh --token=t0kvalue api", leaks: ["t0kvalue"] },
  { id: "--secret value", input: "deploy --secret zz9value", leaks: ["zz9value"] },
  { id: "--api-key value", input: "cli --api-key k1value run", leaks: ["k1value"], keep: ["run"] },
  { id: "--key value", input: "cli --key k2value", leaks: ["k2value"] },
  { id: "--key=value", input: "cli --key=k2value", leaks: ["k2value"] },
  { id: "quoted flag value", input: 'tool --password "two words" next', leaks: ["two words"], keep: ["next"] },
  { id: "mysql -p<value>", input: "mysql -uroot -phunter2 appdb", leaks: ["hunter2"], keep: ["-uroot", "appdb"] },
  { id: "mysql -p value", input: "mysql -u root -p hunter2 appdb", leaks: ["hunter2"] },
  { id: "mysqldump -p<value>", input: "mysqldump -psecret1 appdb > dump.sql", leaks: ["secret1"] },
  { id: "mysqladmin -p value", input: "mysqladmin -p secret2 status", leaks: ["secret2"] },
  { id: "mariadb -p<value>", input: "mariadb -pX9value", leaks: ["X9value"] },
  { id: "mysql -p prompts", input: "mysql -p -h db appdb", leaks: [], keep: ["-p -h db appdb"] },
  { id: "PGPASSWORD=", input: "PGPASSWORD=hunter2 psql -h db", leaks: ["hunter2"], keep: ["psql -h db"] },
  // -p is a port everywhere else.
  { id: "ssh -p 2222 kept", input: "ssh -p 2222 deploy@host", leaks: [], keep: ["ssh -p 2222"] },
  { id: "scp -P and nc -p kept", input: "nc -p 8080 host and ls -p", leaks: [], keep: ["nc -p 8080", "ls -p"] },
];
