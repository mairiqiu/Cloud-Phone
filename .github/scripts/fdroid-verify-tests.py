#!/usr/bin/env python3
"""Regression coverage for authenticated F-Droid icon URL paths."""
import copy, importlib.util, pathlib, unittest
spec = importlib.util.spec_from_file_location("fdroid_verify", pathlib.Path(__file__).with_name("fdroid-verify.py"))
verify = importlib.util.module_from_spec(spec)
spec.loader.exec_module(verify)

class IconPathTests(unittest.TestCase):
    app_prefix = "/com.yiyi.cloud_phone/en-US/"
    repo_path = "/icons/icon.png"
    actual = app_prefix + "icon_gth2nBMx0yfZSCs31LRF4_zMSpGtl5bovEJsYoYo3Cg=.png"

    def fixture(self, path=None, repo_path=None):
        repo = {"name":repo_path if repo_path is not None else self.repo_path,"sha256":"a"*64,"size":100}
        app = {"name":path if path is not None else self.actual,"sha256":"b"*64,"size":200}
        v2 = {"repo":{"icon":{"en-US":repo}},"packages":{verify.APP:{"metadata":{"icon":{"en-US":app}}}}}
        return v2, {"repoIcon":copy.deepcopy(repo),"appIcon":copy.deepcopy(app)}

    def test_padded_base64_icon(self):
        for p in (self.actual, self.app_prefix+"icon_-Ab9__.png",
                  self.app_prefix+"icon_Ab==.png", self.app_prefix+"icon.png"):
            signed, listing = self.fixture(p)
            self.assertEqual((self.repo_path,p), verify.select_icon_paths(signed,listing))

    def test_reject_unsafe_signed_references(self):
        for path in ("//evil.example/icon.png", "/icons/icon.png",
                     self.app_prefix+"../icon.png", self.app_prefix+"%2e%2e%2ficon.png",
                     self.app_prefix+"icon_abc=.png?foo=bar", self.app_prefix+"icon_abc.png#fragment",
                     self.app_prefix+"icon_abc===.png", self.app_prefix+"icon_abc.png\n/icons/icon.png",
                     self.app_prefix+"icon_abc.png/", self.app_prefix+"icon_abc%2f.png",
                     self.app_prefix+"icon_abc .png", self.app_prefix+"icon_abc\\def.png"):
            with self.subTest(path=path):
                signed, listing=self.fixture(path)
                with self.assertRaises(ValueError): verify.select_icon_paths(signed,listing)
        for path in ("/icons/../icon.png","/icons//icon.png","/icons/icon.png?x=1","/icons/other.png"):
            signed, listing=self.fixture(repo_path=path)
            with self.assertRaises(ValueError): verify.select_icon_paths(signed,listing)

    def test_reject_partial_or_mismatched_unsigned_listing(self):
        signed, listing=self.fixture()
        del listing["appIcon"]
        with self.assertRaises(ValueError): verify.select_icon_paths(signed,listing)
        signed, listing=self.fixture()
        listing["appIcon"]["name"]=self.app_prefix+"icon_abc=.png"
        with self.assertRaises(ValueError): verify.select_icon_paths(signed,listing)
        signed, listing=self.fixture()
        listing["repoIcon"]["sha256"]="c"*64
        with self.assertRaises(ValueError): verify.select_icon_paths(signed,listing)

if __name__=="__main__":
    unittest.main()
