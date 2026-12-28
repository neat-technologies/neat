from flask import Blueprint

orders = Blueprint("orders", __name__, url_prefix="/orders")
v1 = Blueprint("v1", __name__, url_prefix="/v1")
admin = Blueprint("admin", __name__, url_prefix="/admin")


@orders.route("/<int:order_id>")
def get_order(order_id):
    return {}


@admin.route("/stats", methods=["GET"])
def stats():
    return {}


v1.register_blueprint(admin)
