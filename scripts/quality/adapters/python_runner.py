"""Static suggestions or a single, explicitly selected unittest file.

Run with -I -B. Only the collection path imports project code. Test stdout/stderr
are intentionally separate from the machine-readable receipt on descriptor 3.
"""
import ast
import hashlib
import importlib.util
import json
from pathlib import Path
import sys
import unittest


def selectors(file, source):
    declarations = {}
    for cls in ast.parse(source, file).body:
        if not isinstance(cls, ast.ClassDef):
            continue
        for method in cls.body:
            if isinstance(method, (ast.FunctionDef, ast.AsyncFunctionDef)) and method.name.startswith("test"):
                declarations.setdefault(cls.name + "." + method.name, []).append(method.lineno)
    return declarations


def flatten(suite):
    for item in suite:
        if isinstance(item, unittest.TestSuite):
            yield from flatten(item)
        else:
            yield item


class Receipt(unittest.TestResult):
    def __init__(self):
        super().__init__()
        self.passed = set()

    def addSuccess(self, test):
        super().addSuccess(test)
        self.passed.add(test)

    def status(self, test):
        def belongs(item):
            return item is test or getattr(item, "test_case", None) is test

        if test in self.unexpectedSuccesses or any(belongs(item) for item, _ in self.failures + self.errors):
            return "fail"
        if any(item is test for item, _ in self.expectedFailures):
            return "todo"
        for item, _ in self.skipped:
            if belongs(item):
                return "skip" if item is test else "incomplete"
        return "pass" if test in self.passed else "unobserved"


def collect(file, cases, whole_files):
    lines = selectors(file, Path(file).read_bytes())
    sys.path.insert(0, str(Path.cwd()))
    name = ".".join(Path(file).with_suffix("").parts)
    spec = importlib.util.spec_from_file_location(name, file)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    loader = unittest.TestLoader()
    candidates = {case["name"]: [] for case in cases}
    suite = loader.loadTestsFromModule(module)
    for test in flatten(suite):
        key = type(test).__name__ + "." + test._testMethodName
        if type(test).__module__ == name and key in candidates:
            candidates[key].append(test)
    # Duplicate definitions in a Python class shadow each other before discovery.
    # Do not treat the last definition as proof of the original behavior.
    result = Receipt()
    selected = [items[0] for key, items in candidates.items() if len(items) == 1 and len(lines.get(key, ())) == 1]
    (suite if whole_files else unittest.TestSuite(selected)).run(result)
    rows = []
    for case in cases:
        key = case["name"]
        matches = candidates[key]
        locations = lines.get(key, ())
        row = {"id": case["id"], "status": "unobserved"}
        if len(matches) > 1 or len(locations) > 1:
            row.update(status="ambiguous")
        elif matches and locations:
            row.update(status=result.status(matches[0]), line=locations[0])
        rows.append(row)
    receipt = {"file": file, "success": result.wasSuccessful() and not loader.errors, "results": rows}
    if whole_files and not result.skipped and not result.expectedFailures:
        receipt["wholeFile"] = True
    return receipt


def main():
    request = json.load(sys.stdin)
    output = {"runtime": "Python " + sys.version.split()[0]}
    if sys.argv[1] == "discover":
        tests = []
        skipped = []
        inventory = request.get("inventory")
        digests = {}
        for file in request["files"]:
            try:
                source = Path(file).read_bytes()
                declarations = selectors(file, source)
                if inventory:
                    digests[file] = hashlib.sha256(source).hexdigest()
                for name, lines in declarations.items():
                    for _ in range(len(lines) if inventory else 1):
                        tests.append({"file": file, "name": name})
            except (ValueError, SyntaxError, OSError, RecursionError):
                skipped.append(file)
        if inventory:
            output["skipped"] = skipped
            output["digests"] = digests
        output["tests"] = tests
    else:
        output["receipt"] = collect(request["file"], request["cases"], request["wholeFiles"])
    with open(3, "w", encoding="utf-8") as stream:
        json.dump(output, stream)


if __name__ == "__main__":
    main()
