from setuptools import find_packages, setup

setup(
    name="webapp",
    version="0.1.0",
    packages=find_packages(),
    install_requires=["flask>=3.0", "gunicorn>=22.0"],
)
